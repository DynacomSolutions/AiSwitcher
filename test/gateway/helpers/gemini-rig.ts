/**
 * Shared fake Google upstream for gateway tests: the real gateway app code runs against a fake Gemini backend, a memory store and a fake
 * clock. No live call. Every credential-shaped value is synthetic. Other providers can reuse `Rig` through the `answer` callback.
 */
import { createAdminApp } from "../../../src/gateway/admin.ts";
import { createGatewayApp, type GatewayDeps } from "../../../src/gateway/app.ts";
import { GeminiState } from "../../../src/gateway/gemini-state.ts";
import { LedgerBuffer } from "../../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../../src/gateway/store.ts";
import { generateToken } from "../../../src/gateway/tokens.ts";
import type { createUsageSource } from "../../../src/gateway/usage-source.ts";
import type { GatewayApp, UsageRow } from "../../../src/gateway/types.ts";
import type { PoolUsage } from "../../../src/identities/pool/adapter.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT } from "../../../src/identities/gemini-oauth.ts";

export const T0 = Date.parse("2026-11-29T08:00:00.000Z");
export const ADMIN = "adm-SYNTHETIC_FIXTURE-0123456789abcdef";
const dec = new TextDecoder();
export interface Call {
  url: string;
  headers: Headers;
  body: string;
}

/** The envelope of a Code Assist call as the Antigravity CLI sends it. The project is the one the client keeps from its latest loadCodeAssist answer: any member's. */
export const CACHED = "SYNTHETIC_FIXTURE-cached-project-0002";
export const envelope = (model: string, body: string): string =>
  JSON.stringify({ project: CACHED, requestId: "agent/SYNTHETIC_FIXTURE-uuid-1/1764403200000/SYNTHETIC_FIXTURE-uuid-2/1", request: JSON.parse(body), model: `models/${model}`, userAgent: ANTIGRAVITY_CLIENT_USER_AGENT, requestType: "agent" });
export const projectOf = (member: string): string => `SYNTHETIC_FIXTURE-project-${member}`;

export class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

/** A state whose live model list holds every model: the model bound is tested in gemini.test.ts. */
export class OpenModelsState extends GeminiState {
  override async liveModels(): Promise<Set<string> | undefined> {
    return { has: () => true } as unknown as Set<string>;
  }
}

export class Rig {
  clock = T0;
  calls: Call[] = [];
  logs: Array<Record<string, unknown>> = [];
  state: GeminiState = new OpenModelsState();
  blocked: string[] = [];
  token = "";
  gw!: ReturnType<typeof createGatewayApp>;
  ledger!: LedgerBuffer;
  store!: CapturingStore;
  readings = new Map<string, PoolUsage>();
  refreshed: string[] = [];

  async call(model = "gemini-synthetic-1", body = '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}', method = "generateContent", signal?: AbortSignal): Promise<Response> {
    const query = method === "streamGenerateContent" ? "?alt=sse" : "";
    const res = await this.gw.request(`http://gw.test/gem/v1internal:${method}${query}`, { method: "POST", body: envelope(model, body), signal, headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT } });
    return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
  }
  who(): string[] {
    return this.calls.map((c) => /tok-(\w+)-/.exec(c.headers.get("authorization") ?? "")?.[1] ?? "?");
  }
  /** The ledger rows written so far. */
  async rows(): Promise<UsageRow[]> {
    await this.ledger.flush();
    return this.store.written;
  }
  /** The admin `GET /limits` rows for the members, read from the state of this rig. */
  async limits(): Promise<Array<Record<string, unknown>>> {
    const admin = createAdminApp({
      store: this.store,
      adminToken: ADMIN,
      now: () => new Date(this.clock),
      poolMembers: async (p) => (p === "gemini" ? ["a", "b"] : []),
      usageFor: async (_p, identity) => this.readings.get(identity),
      holdsFor: async (_p, identity) => this.state.holdRowsOf(identity, this.clock),
    });
    const res = await admin.request("http://admin.test/limits?provider=gemini", { headers: { authorization: `Bearer ${ADMIN}` } });
    return ((await res.json()) as { limits: Array<Record<string, unknown>> }).limits;
  }
}

export async function rig(answer: (call: Call, who: string) => Response | Promise<Response>, over: { members?: string[]; creds?: GatewayDeps["creds"]; readingFor?: (identity: string) => PoolUsage | undefined | Promise<PoolUsage | undefined>; rejections?: string[]; app?: Partial<GatewayApp>; sleep?: (r: Rig, ms: number, signal: AbortSignal) => Promise<void>; drainSignal?: AbortSignal; usageSource?: ReturnType<typeof createUsageSource>; holdShare?: GatewayDeps["holdShare"] } = {}): Promise<Rig> {
  const r = new Rig();
  const store = new CapturingStore();
  r.store = store;
  r.ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "ns", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...over.app };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: new Date(T0).toISOString() });
  r.token = t.token;
  const deps: GatewayDeps = {
    store,
    ledger: r.ledger,
    creds:
      over.creds ??
      ({
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) }),
        refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
        markBlocked: async (_p: string, identity: string) => { r.blocked.push(identity); },
        loggedOut: async (_p: string, identity: string) => r.blocked.includes(identity),
      } as unknown as GatewayDeps["creds"]),
    usageFor: over.usageSource?.get ?? (async (_p, identity) => r.readings.get(identity)),
    refreshUsage: async (_p, identity) => {
      r.refreshed.push(identity);
      if (over.usageSource) return over.usageSource.refreshNow("gemini", identity);
      const reading = await over.readingFor?.(identity);
      if (reading) r.readings.set(identity, reading);
    },
    poolMembers: async () => over.members ?? ["a", "b"],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === "string" ? init.body : init?.body ? dec.decode(init.body as Uint8Array) : "";
      const c: Call = { url, headers: new Headers(init?.headers), body };
      r.calls.push(c);
      return answer(c, /tok-(\w+)-/.exec(c.headers.get("authorization") ?? "")?.[1] ?? "?");
    }) as unknown as typeof fetch,
    now: () => new Date(r.clock),
    metrics: over.rejections ? { ...noopMetrics, rejection: (_app: string, reason: string) => { over.rejections!.push(reason); } } : noopMetrics,
    log: (line) => { try { r.logs.push(JSON.parse(line) as Record<string, unknown>); } catch { /* not a JSON line */ } },
    sleep: (ms, signal) => over.sleep?.(r, ms, signal) ?? Promise.resolve(),
    drainSignal: over.drainSignal,
    geminiState: r.state,
    ...(over.holdShare ? { holdShare: over.holdShare } : {}),
  };
  r.gw = createGatewayApp(deps);
  return r;
}
export const ok = (text: string, extra: Record<string, unknown> = {}) => Response.json({ response: { candidates: [{ content: { role: "model", parts: [{ text }] } }], modelVersion: "gemini-synthetic-1" }, ...extra });
export const answerBody = async (res: Response): Promise<string> => ((await res.json()) as { response: { candidates: Array<{ content: { parts: Array<{ text: string }> } }> } }).response.candidates[0]!.content.parts[0]!.text;
export const errBody = (code: number, status: string, details: unknown[], message = "m") => JSON.stringify({ error: { code, status, message, details } });
export const RETRY = (delay: string) => ({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay });
export const INFO = (reason: string, metadata?: Record<string, string>) => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, ...(metadata ? { metadata } : {}) });
export const limitBody = (code: number, status: string, details: unknown[]) => new Response(errBody(code, status, details), { status: code, headers: { "content-type": "application/json" } });

