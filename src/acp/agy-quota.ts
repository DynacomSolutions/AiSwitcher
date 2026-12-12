import { AGY_QUOTA_HEADER, AGY_QUOTA_PATH, agyQuotaModel, type AgyQuotaReceipt } from "../shared/agy-quota.ts";
import { parseToken } from "../gateway/tokens.ts";
import { MAX_RESET_MS } from "./limit-snooze.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Json : undefined;
const AUTH_ID = "ais-agent-run-gateway-auth";
const SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork", "session/close", "session/set_model", "session/set_config_option"]);
const LOOKUP_TIMEOUT_MS = 2_500;
const RECHECK_MS = 250;

/** Keeps the private launcher authentication and the selected model of each ACP session in memory. */
export class AgyQuota {
  private readonly models = new Map<string, { id?: string; configId?: string }>();
  private readonly pending = new Map<unknown, { session?: string; model?: string; configId?: string; close?: boolean }>();
  private auth?: { url: string; authorization: string; key: string };

  constructor(private readonly baseUrl: string | undefined, private readonly fetcher: typeof fetch = fetch) {}

  fromClient(msg: Json): string | undefined {
    const params = obj(msg.params);
    if (msg.id === AUTH_ID && msg.method === "authenticate" && params?.methodId === "gateway") {
      this.auth = undefined;
      const meta = obj(params._meta);
      const gateway = obj(meta?.gateway);
      const base = gateway?.baseUrl;
      const headers = obj(gateway?.headers);
      const authorization = headers?.Authorization;
      // The launcher gives the relay its approved URL in the environment. Never fetch a URL chosen in ACP.
      if (typeof base !== "string" || base !== this.baseUrl?.replace(/\/$/, "") ||
          typeof authorization !== "string" || !authorization.startsWith("Bearer ") || !parseToken(authorization.slice(7))) return undefined;
      const url = new URL(base);
      if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) return undefined;
      const key = crypto.randomUUID().replaceAll("-", "");
      this.auth = { url: url.href.replace(/\/$/, ""), authorization, key };
      return JSON.stringify({ ...msg, params: { ...params, _meta: { ...meta, gateway: { ...gateway, headers: { ...headers, [AGY_QUOTA_HEADER]: key } } } } });
    }
    if (typeof msg.method === "string" && SESSION_METHODS.has(msg.method) && (typeof msg.id === "string" || typeof msg.id === "number")) {
      const session = typeof params?.sessionId === "string" ? params.sessionId : undefined;
      const configId = typeof params?.configId === "string" ? params.configId : undefined;
      const model = msg.method === "session/set_model" ? agyQuotaModel(params?.modelId) : agyQuotaModel(params?.value);
      this.pending.set(msg.id, { session, model, configId, close: msg.method === "session/close" });
    }
    return undefined;
  }

  fromAgent(msg: Json): void {
    if (msg.method === "session/update") {
      const params = obj(msg.params);
      const update = obj(params?.update);
      if (update?.sessionUpdate === "config_option_update" && typeof params?.sessionId === "string") this.noteModel(params.sessionId, update);
      return;
    }
    if (msg.method !== undefined) return;
    if (msg.id === AUTH_ID && (!Object.hasOwn(msg, "result") || msg.error !== undefined)) this.auth = undefined;
    const request = this.pending.get(msg.id);
    if (!request) return;
    this.pending.delete(msg.id);
    const result = obj(msg.result);
    if (!result) return;
    const session = typeof result.sessionId === "string" ? result.sessionId : request.session;
    if (session === undefined) return;
    if (request.close) {
      this.models.delete(session);
      return;
    }
    const previous = this.models.get(session);
    const selected = request.configId === undefined || request.configId === previous?.configId ? request.model : undefined;
    this.noteModel(session, result, selected);
  }

  private noteModel(session: string, value: Json, selected?: string): void {
    const option = (Array.isArray(value.configOptions) ? value.configOptions : []).map(obj).find((o) => o?.category === "model");
    const previous = this.models.get(session);
    const configId = typeof option?.id === "string" ? option.id : previous?.configId;
    const id = agyQuotaModel(option?.currentValue) ?? agyQuotaModel(obj(value.models)?.currentModelId) ?? selected ?? previous?.id;
    this.models.set(session, { id, configId });
  }

  model(session: string): string | undefined {
    return this.models.get(session)?.id;
  }

  resetPending(): void {
    this.pending.clear();
  }

  async reset(model: string, startedAt: number, now: () => number): Promise<Date | undefined> {
    const auth = this.auth;
    if (!auth) return undefined;
    const url = new URL(auth.url + AGY_QUOTA_PATH);
    url.searchParams.set("model", model);
    const endedAt = now();
    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.fetcher(url, { headers: { authorization: auth.authorization, [AGY_QUOTA_HEADER]: auth.key }, redirect: "error", signal });
        if (res.ok) {
          const receipt = await res.json() as Partial<AgyQuotaReceipt>;
          const current = now();
          if (typeof receipt?.startedAt === "number" && receipt.startedAt >= startedAt && receipt.startedAt <= endedAt &&
              typeof receipt.resetAt === "number" && Number.isSafeInteger(receipt.resetAt) &&
              receipt.resetAt > current && receipt.resetAt <= current + MAX_RESET_MS) return new Date(receipt.resetAt);
        } else {
          await res.body?.cancel();
          if (res.status !== 404) return undefined;
        }
      } catch {
        return undefined;
      }
      if (attempt === 0) await Bun.sleep(RECHECK_MS);
    }
    return undefined;
  }
}
