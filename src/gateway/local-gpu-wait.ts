import { readFileSync } from "node:fs";
import { agentSessionsPath, inClusterKube } from "./chat/kube-http.ts";
import { GATEWAY_ERROR_HEADER, GATEWAY_MESSAGE_PREFIX, GATEWAY_UPSTREAM_HEADER } from "./errors.ts";
import { skipJsonWhitespace } from "./model-scan.ts";
import type { GatewayProvider } from "./types.ts";

export type LocalGpuProvider = "basalt" | "localllm";

export function isLocalGpuProvider(provider: GatewayProvider): provider is LocalGpuProvider {
  return provider === "basalt" || provider === "localllm";
}

export interface GpuAgentSession {
  metadata?: {
    name?: string;
    creationTimestamp?: string;
  };
  spec?: {
    gpu?: boolean;
    toolset?: string;
    node?: string;
  };
  status?: {
    phase?: string;
    node?: string;
    gpu?: unknown;
    startedAt?: string;
  };
}

export interface PoolHoldLimits {
  /** Longest one request is held. Default 1 h. */
  maxMs: number;
  /** Time between two replays. Default 5 s. */
  replayMs: number;
  /** Time between two SSE keepalive comments. Default 10 s. */
  keepaliveMs: number;
  /** Time between repeated status updates when the holder stays the same. Default 30 s. */
  statusUpdateMs: number;
  /** Most requests held at once on this replica. Default 200. */
  maxHeld: number;
  /** Most request-body bytes held at once on this replica. Default 256 MiB. */
  maxBytes: number;
}

export const DEFAULT_LOCAL_GPU_HOLD: PoolHoldLimits = {
  maxMs: 3_600_000,
  replayMs: 5_000,
  keepaliveMs: 10_000,
  statusUpdateMs: 30_000,
  maxHeld: 200,
  maxBytes: 256 * 1024 * 1024,
};

/** Tracks held requests and buffered request bytes on one replica. */
export class PoolHoldGate {
  held = 0;
  bytes = 0;

  constructor(readonly limits: Pick<PoolHoldLimits, "maxHeld" | "maxBytes">) {}

  tryEnter(bytes: number): boolean {
    if (this.held >= this.limits.maxHeld || this.bytes + bytes > this.limits.maxBytes) return false;
    this.held++;
    this.bytes += bytes;
    return true;
  }

  leaveHeld(): void {
    if (this.held > 0) this.held--;
  }

  releaseBytes(bytes: number): void {
    this.bytes = Math.max(0, this.bytes - bytes);
  }

  leave(bytes: number): void {
    this.leaveHeld();
    this.releaseBytes(bytes);
  }
}

export interface LocalGpuWaitConfig {
  /** Override AgentSession lookup (primarily for unit tests). */
  listAgentSessions?: (signal?: AbortSignal) => Promise<readonly GpuAgentSession[]>;
  /** Cache TTL for AgentSession lookups in ms. Default 5_000. */
  cacheMs?: number;
  /** Timeout for in-cluster Kubernetes API lookup in ms. Default 2_000. */
  kubeTimeoutMs?: number;
  /** Override hold gate (primarily for unit tests to inspect held/bytes). */
  gate?: PoolHoldGate;
  /** Override hold limits (timers and capacity). */
  limits?: Partial<PoolHoldLimits>;
  /** Override fetch for in-cluster Kubernetes API calls. */
  kubeFetch?: typeof fetch;
  /** Override environment for in-cluster Kubernetes config. */
  env?: NodeJS.ProcessEnv;
  /** Override file reader for ServiceAccount token and CA cert. */
  readFile?: (path: string) => string;
  /** Override clock in ms. */
  now?: () => number;
}

export interface LocalGpuWaitState {
  readonly gate: PoolHoldGate;
  readonly limits: PoolHoldLimits;
  getStatus(provider: LocalGpuProvider, signal?: AbortSignal): Promise<string>;
}

const GPU_TOOLSETS = new Set(["media-gpu", "lora-gpu"]);
const BASALT_NODES = new Set(["hq"]);
const LOCALLLM_NODES = new Set(["hq0", "hq1"]);

const DEFAULT_CACHE_MS = 5_000;
const DEFAULT_KUBE_TIMEOUT_MS = 2_000;
const DEFAULT_AGENT_SESSIONS_NAMESPACE = "agents";

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ConnectionRefused",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "ETIMEDOUT",
]);

const TRANSIENT_MESSAGE_RE = /\b(ECONNREFUSED|ConnectionRefused|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ETIMEDOUT)\b|Unable to connect|Connection refused/i;

/**
 * Returns true when an error from `fetch` looks like a transient connection failure
 * (e.g. local-llm-hq stopped for GPU preemption or restarting).
 */
export function isTransientGpuError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth++) {
    if (typeof cur === "object") {
      const rec = cur as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
      if (rec.name === "AbortError" || rec.name === "GatewayCredentialError" || rec.name === "RefreshCooldownError" || rec.name === "NotRefreshableError" || rec.name === "SwapLockError") {
        return false;
      }
      if (typeof rec.code === "string" && TRANSIENT_CODES.has(rec.code)) return true;
      if (typeof rec.name === "string" && TRANSIENT_CODES.has(rec.name)) return true;
      if (typeof rec.message === "string" && TRANSIENT_MESSAGE_RE.test(rec.message)) return true;
      cur = rec.cause;
    } else if (typeof cur === "string") {
      return TRANSIENT_MESSAGE_RE.test(cur);
    } else {
      break;
    }
  }
  return false;
}

/** True when a buffered JSON request body has top-level `"stream": true`. */
export function wantsStream(bytes: Uint8Array | undefined): boolean {
  if (!bytes || bytes.length === 0) return false;
  if (bytes[skipJsonWhitespace(bytes, 0)] !== 0x7b) return false;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).stream === true;
  } catch {
    return false;
  }
}

function formatDuration(startedAtIso: string | undefined, nowMs: number): string {
  if (!startedAtIso) return "0s";
  const ts = Date.parse(startedAtIso);
  if (!Number.isFinite(ts)) return "0s";
  const totalSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function isRunningGpuSession(session: GpuAgentSession, nodes: ReadonlySet<string>): boolean {
  if (session.status?.phase !== "Running") return false;
  const node = session.status?.node;
  if (typeof node !== "string" || !nodes.has(node)) return false;
  if (session.spec?.gpu === true) return true;
  if (typeof session.spec?.toolset === "string" && GPU_TOOLSETS.has(session.spec.toolset)) return true;
  return Boolean(session.status?.gpu);
}

/** Formats the user-visible waiting status message for `basalt` or `localllm`. */
export function formatGpuWaitMessage(
  provider: LocalGpuProvider,
  sessions: readonly GpuAgentSession[],
  nowMs: number,
): string {
  const nodes = provider === "basalt" ? BASALT_NODES : LOCALLLM_NODES;
  const prefix = provider === "basalt" ? "Waiting for Basalt on hq RTX 5080" : "Waiting for Local LLM on hq0/hq1";
  const holders = sessions.filter((s) => isRunningGpuSession(s, nodes));
  if (holders.length === 0) {
    return `${prefix}: reloading model weights; resumes automatically in ~20s.`;
  }
  const primary = holders[0]!;
  const toolset = typeof primary.spec?.toolset === "string" && primary.spec.toolset.trim() ? primary.spec.toolset.trim() : "gpu";
  const name = primary.metadata?.name?.trim() || "unknown";
  const duration = formatDuration(primary.status?.startedAt ?? primary.metadata?.creationTimestamp, nowMs);
  const extra = holders.length > 1 ? ` (+${holders.length - 1} more)` : "";
  return `${prefix}: GPU busy with ${toolset} session ${name} (running ${duration})${extra}; resumes automatically when the GPU is free.`;
}

/**
 * Creates a cached in-cluster Kubernetes `AgentSession` reader.
 * Fails open with an empty list outside Kubernetes or on any error/timeout.
 */
export function createKubeSessionLister(options?: Pick<LocalGpuWaitConfig, "cacheMs" | "kubeTimeoutMs" | "kubeFetch" | "env" | "readFile" | "now">): (signal?: AbortSignal) => Promise<readonly GpuAgentSession[]> {
  const cacheMs = options?.cacheMs ?? DEFAULT_CACHE_MS;
  const timeoutMs = options?.kubeTimeoutMs ?? DEFAULT_KUBE_TIMEOUT_MS;
  const fetchFn = options?.kubeFetch ?? fetch;
  const env = options?.env ?? process.env;
  const readFile = options?.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const now = options?.now ?? Date.now;
  const group = env.AIS_GATEWAY_CHAT_GROUP?.trim() || env.AIS_AGENT_PODS_GROUP?.trim() || "";
  const namespace = env.AIS_GATEWAY_CHAT_NAMESPACE?.trim() || DEFAULT_AGENT_SESSIONS_NAMESPACE;
  const sessionsPath = group ? agentSessionsPath(group, namespace) : undefined;

  let kube: ReturnType<typeof inClusterKube> | null | undefined;
  let cached: readonly GpuAgentSession[] = [];
  let cachedAt = -Infinity;
  let inflight: Promise<readonly GpuAgentSession[]> | undefined;

  const getKube = (): ReturnType<typeof inClusterKube> | null => {
    if (kube !== undefined) return kube;
    try {
      kube = inClusterKube(env, readFile, now);
    } catch {
      kube = null;
    }
    return kube;
  };

  return async (signal?: AbortSignal): Promise<readonly GpuAgentSession[]> => {
    const t = now();
    if (cacheMs > 0 && t - cachedAt < cacheMs && t >= cachedAt) {
      return cached;
    }
    if (inflight) return inflight;
    if (!sessionsPath) {
      cached = [];
      cachedAt = t;
      return cached;
    }
    const client = getKube();
    if (!client) {
      cached = [];
      cachedAt = t;
      return cached;
    }
    inflight = (async () => {
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const init: Record<string, unknown> = {
          method: "GET",
          headers: {
            Authorization: `Bearer ${client.token()}`,
            Accept: "application/json",
          },
          signal: combined,
        };
        if (client.ca) init.tls = { ca: client.ca };
        const res = await fetchFn(`${client.baseUrl}${sessionsPath}`, init as RequestInit);
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return cached;
        }
        const body = (await res.json()) as { items?: unknown };
        const items = Array.isArray(body.items) ? (body.items as GpuAgentSession[]) : [];
        cached = items;
        cachedAt = now();
        return items;
      } catch {
        return cached;
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  };
}

export function createLocalGpuWaitState(config?: LocalGpuWaitConfig): LocalGpuWaitState {
  const limits: PoolHoldLimits = { ...DEFAULT_LOCAL_GPU_HOLD, ...config?.limits };
  const gate = config?.gate ?? new PoolHoldGate(limits);
  const now = config?.now ?? Date.now;
  const cacheMs = config?.cacheMs ?? (config?.listAgentSessions ? 0 : DEFAULT_CACHE_MS);

  const rawList = config?.listAgentSessions ?? createKubeSessionLister({
    cacheMs,
    ...(config?.kubeTimeoutMs !== undefined ? { kubeTimeoutMs: config.kubeTimeoutMs } : {}),
    ...(config?.kubeFetch ? { kubeFetch: config.kubeFetch } : {}),
    ...(config?.env ? { env: config.env } : {}),
    ...(config?.readFile ? { readFile: config.readFile } : {}),
    now,
  });

  let cachedSessions: readonly GpuAgentSession[] = [];
  let cachedAt = -Infinity;

  const listSessions = async (signal?: AbortSignal): Promise<readonly GpuAgentSession[]> => {
    if (!config?.listAgentSessions) return rawList(signal);
    const t = now();
    if (cacheMs > 0 && t - cachedAt < cacheMs && t >= cachedAt) return cachedSessions;
    try {
      cachedSessions = await rawList(signal);
      cachedAt = now();
      return cachedSessions;
    } catch {
      return [];
    }
  };

  return {
    gate,
    limits,
    async getStatus(provider: LocalGpuProvider, signal?: AbortSignal): Promise<string> {
      const sessions = await listSessions(signal).catch(() => [] as readonly GpuAgentSession[]);
      return formatGpuWaitMessage(provider, sessions, now());
    },
  };
}

/** HTTP 503 response for non-streamed requests (or when the hold gate is full). */
export function gpuPreempted503(statusMessage: string): Response {
  const text = statusMessage.startsWith(GATEWAY_MESSAGE_PREFIX) ? statusMessage : `${GATEWAY_MESSAGE_PREFIX}${statusMessage}`;
  const body = {
    error: {
      message: text,
      type: "server_error",
      param: null,
      code: "gpu_preempted",
    },
  };
  return new Response(JSON.stringify(body), {
    status: 503,
    headers: {
      "content-type": "application/json",
      "retry-after": "15",
      [GATEWAY_ERROR_HEADER]: "gpu_preempted",
    },
  });
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface LocalGpuWaitHoldInput {
  provider: LocalGpuProvider;
  model: string | undefined;
  bytesLen: number;
  gate: PoolHoldGate;
  limits: PoolHoldLimits;
  releaseBody: (() => void) | undefined;
  initialStatus: string;
  getStatus: (signal?: AbortSignal) => Promise<string>;
  replay: (signal: AbortSignal) => Promise<Response>;
  clientSignal: AbortSignal;
  drainSignal: AbortSignal | undefined;
  now: () => number;
  onReplayAccepted?: () => void;
  onChunk?: (chunk: Uint8Array) => void;
  onFinish?: (outcome: { status: string; httpStatus: number; reason?: string }) => void;
}

/**
 * Starts an OpenAI-compatible SSE hold stream that emits live `[Waiting for GPU]`
 * `reasoning_content` updates, keeps the connection alive, replays the buffered request
 * until the local GPU backend is ready, and then pipes the upstream SSE stream seamlessly.
 */
export function startLocalGpuWaitHold(input: LocalGpuWaitHoldInput): Response {
  const {
    provider,
    model,
    bytesLen,
    gate,
    limits,
    releaseBody,
    initialStatus,
    getStatus,
    replay,
    clientSignal,
    drainSignal,
    now,
    onReplayAccepted,
    onChunk,
    onFinish,
  } = input;

  const encoder = new TextEncoder();
  const readyLabel = provider === "basalt" ? "Basalt" : "Local LLM";
  const chunkId = `chatcmpl-gpu-wait-${Math.floor(now())}`;
  const modelName = model ?? provider;

  let gateReleased = false;
  let bodyReleased = false;
  let finished = false;
  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  let activeReader: { cancel(reason?: unknown): Promise<void> } | undefined;
  const loopAbort = new AbortController();

  const releaseResources = (): void => {
    if (!gateReleased) {
      gateReleased = true;
      gate.leave(bytesLen);
    }
    if (!bodyReleased) {
      bodyReleased = true;
      releaseBody?.();
    }
  };

  const stopKeepalive = (): void => {
    if (keepaliveTimer !== undefined) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
  };

  const finishOnce = (status: string, httpStatus: number, reason?: string): void => {
    if (finished) return;
    finished = true;
    onFinish?.({ status, httpStatus, ...(reason !== undefined ? { reason } : {}) });
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const closeSafely = (): void => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed or errored
        }
      };

      const enqueueText = (text: string): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          closed = true;
          loopAbort.abort();
          return false;
        }
      };

      const emitReasoning = (text: string, includeRole: boolean): boolean => {
        const delta = includeRole
          ? { role: "assistant", reasoning_content: text }
          : { reasoning_content: text };
        const payload = {
          id: chunkId,
          object: "chat.completion.chunk",
          created: Math.floor(now() / 1000),
          model: modelName,
          choices: [{ index: 0, delta, finish_reason: null }],
        };
        return enqueueText(`data: ${JSON.stringify(payload)}\n\n`);
      };

      const emitSseError = (message: string, code: string): void => {
        const text = message.startsWith(GATEWAY_MESSAGE_PREFIX) ? message : `${GATEWAY_MESSAGE_PREFIX}${message}`;
        const payload = {
          error: {
            message: text,
            type: "server_error",
            param: null,
            code,
          },
        };
        enqueueText(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
      };

      const onClientAbort = (): void => {
        stopKeepalive();
        releaseResources();
        loopAbort.abort();
        void activeReader?.cancel().catch(() => undefined);
        closeSafely();
        finishOnce("client_aborted", 499);
      };

      const onDrain = (): void => {
        loopAbort.abort();
      };

      clientSignal.addEventListener("abort", onClientAbort, { once: true });
      drainSignal?.addEventListener("abort", onDrain, { once: true });

      const cleanupListeners = (): void => {
        clientSignal.removeEventListener("abort", onClientAbort);
        drainSignal?.removeEventListener("abort", onDrain);
      };

      if (clientSignal.aborted) {
        cleanupListeners();
        onClientAbort();
        return;
      }

      emitReasoning(`[Waiting for GPU] ${initialStatus}\n`, true);

      keepaliveTimer = setInterval(() => {
        enqueueText(": keepalive\n\n");
      }, limits.keepaliveMs);

      void (async () => {
        const deadline = now() + limits.maxMs;
        let lastStatus = initialStatus;
        let lastStatusAt = now();

        try {
          while (!closed) {
            const remaining = deadline - now();
            if (remaining <= 0) {
              stopKeepalive();
              emitSseError(`timed out waiting for ${readyLabel} GPU`, "gpu_wait_timeout");
              releaseResources();
              closeSafely();
              finishOnce("upstream_error", 503, "gpu_wait_timeout");
              return;
            }

            await waitMs(Math.min(limits.replayMs, remaining), loopAbort.signal);

            if (closed || clientSignal.aborted) {
              stopKeepalive();
              releaseResources();
              closeSafely();
              finishOnce("client_aborted", 499);
              return;
            }

            if (drainSignal?.aborted) {
              stopKeepalive();
              emitSseError("gateway is draining while waiting for GPU", "hold_drained");
              releaseResources();
              closeSafely();
              finishOnce("rejected", 503, "hold_drained");
              return;
            }

            let res: Response | undefined;
            let transient = false;
            try {
              res = await replay(loopAbort.signal);
            } catch (err) {
              if (closed || clientSignal.aborted) {
                stopKeepalive();
                releaseResources();
                closeSafely();
                finishOnce("client_aborted", 499);
                return;
              }
              if (drainSignal?.aborted) {
                stopKeepalive();
                emitSseError("gateway is draining while waiting for GPU", "hold_drained");
                releaseResources();
                closeSafely();
                finishOnce("rejected", 503, "hold_drained");
                return;
              }
              if (isTransientGpuError(err)) {
                transient = true;
              } else {
                stopKeepalive();
                emitSseError("could not reach the upstream provider while waiting for GPU", "upstream_unreachable");
                releaseResources();
                closeSafely();
                finishOnce("upstream_error", 502, "upstream_unreachable");
                return;
              }
            }

            if (res) {
              if (closed || clientSignal.aborted) {
                await res.body?.cancel().catch(() => undefined);
                stopKeepalive();
                releaseResources();
                closeSafely();
                finishOnce("client_aborted", 499);
                return;
              }

              const ct = (res.headers.get("content-type") ?? "").toLowerCase();
              if (res.ok && ct.includes("text/event-stream")) {
                stopKeepalive();
                emitReasoning(`[Waiting for GPU] ${readyLabel} is ready, resuming...\n\n`, false);
                releaseResources();
                onReplayAccepted?.();

                if (res.body) {
                  const reader = res.body.getReader();
                  activeReader = reader;
                  try {
                    for (;;) {
                      const r = await reader.read();
                      if (r.done || closed) break;
                      if (r.value.length > 0) {
                        onChunk?.(r.value);
                        controller.enqueue(r.value);
                      }
                    }
                  } catch {
                    if (clientSignal.aborted || closed) {
                      closeSafely();
                      finishOnce("client_aborted", 499);
                      return;
                    }
                    closeSafely();
                    finishOnce("stream_error", res.status);
                    return;
                  } finally {
                    activeReader = undefined;
                  }
                }
                closeSafely();
                finishOnce("ok", res.status);
                return;
              }

              if (res.status === 503) {
                await res.body?.cancel().catch(() => undefined);
                transient = true;
              } else {
                await res.body?.cancel().catch(() => undefined);
                stopKeepalive();
                emitSseError(`upstream returned HTTP ${res.status} while resuming`, "upstream_error");
                releaseResources();
                closeSafely();
                finishOnce("upstream_error", res.status);
                return;
              }
            }

            if (transient && !closed) {
              const currentStatus = await getStatus(loopAbort.signal).catch(() => lastStatus);
              const t = now();
              if (!closed && (currentStatus !== lastStatus || t - lastStatusAt >= limits.statusUpdateMs)) {
                lastStatus = currentStatus;
                lastStatusAt = t;
                emitReasoning(`[Waiting for GPU] ${currentStatus}\n`, false);
              }
            }
          }
        } finally {
          stopKeepalive();
          cleanupListeners();
          releaseResources();
          closeSafely();
        }
      })();
    },
    cancel() {
      closed = true;
      stopKeepalive();
      releaseResources();
      loopAbort.abort();
      finishOnce("client_aborted", 499);
      return activeReader?.cancel().catch(() => undefined);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-ais-waiting-reason": "gpu_preempted",
      [GATEWAY_UPSTREAM_HEADER]: provider,
    },
  });
}
