import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import { consumerOf, type IdentityUsageRow, type InflightRequestRow, type ModelDailyUsageRow, type ModelUsageRow, type RouteKind, type SessionUsage, type UsageHistoryRow } from "./types.ts";
import type { ConcurrencyBucket, ConcurrencyGranularity, ConcurrencyRange, ConcurrencySeriesResult } from "./concurrency.ts";

/** One row of the admin `GET /usage` answer: an app's tokens over a window. */
export interface GatewayAppUsage {
  app: string;
  /** The app group of the key. Derived from the name when an older admin sends none. */
  consumer: string;
  provider: string;
  days: number;
  tokens: number;
  /** Newest ledger row of the app inside the window; absent when the app has no row in it. */
  lastUsedAt?: string;
}

export interface GatewayUsageView {
  /** False when no admin URL and token are available to this process. */
  configured: boolean;
  rows: GatewayAppUsage[];
  /** Short reason when the admin API could not be read; never carries a token. */
  error?: string;
}

/** Maps the admin `GET /usage` body to rows, dropping malformed entries and sorting by tokens. */
export function mapGatewayUsage(json: unknown): GatewayAppUsage[] {
  const list = (json as { usage?: unknown } | null | undefined)?.usage;
  if (!Array.isArray(list)) return [];
  const rows: GatewayAppUsage[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.app !== "string" || r.app === "") continue;
    const tokens = Number(r.tokens ?? 0);
    const days = Number(r.days ?? 0);
    const provider = typeof r.provider === "string" ? r.provider : "";
    rows.push({
      app: r.app,
      consumer: typeof r.consumer === "string" && r.consumer !== "" ? r.consumer : consumerOf(r.app),
      provider,
      days: Number.isFinite(days) ? days : 0,
      tokens: Number.isFinite(tokens) && tokens > 0 ? tokens : 0,
      ...(typeof r.lastUsedAt === "string" && Number.isFinite(Date.parse(r.lastUsedAt)) ? { lastUsedAt: r.lastUsedAt } : {}),
    });
  }
  return rows.sort((a, b) => b.tokens - a.tokens || a.app.localeCompare(b.app));
}

/** The text section appended to `ais usage`. Empty string when there is nothing to say. */
export function formatGatewayUsageSection(view: GatewayUsageView): string {
  if (!view.configured) return "";
  const lines = ["", "Gateway apps"];
  if (view.error) {
    lines.push(`  unavailable: ${view.error}`);
    return lines.join("\n");
  }
  if (view.rows.length === 0) {
    lines.push("  no gateway apps");
    return lines.join("\n");
  }
  const days = view.rows[0]!.days;
  const head = ["APP", "PROVIDER", `TOKENS (${days}d)`];
  const body = view.rows.map((r) => [r.app, r.provider, r.tokens.toLocaleString("en-GB")]);
  const all = [head, ...body];
  const widths = head.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  for (const r of all) lines.push("  " + r.map((c, i) => (i === 2 ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join("  ").trimEnd());
  return lines.join("\n");
}

export interface LoadGatewayUsageDeps {
  admin?: { url: string; token: string };
  fetch?: typeof fetch;
  secretsPath?: string;
  timeoutMs?: number;
  /** Upper bound of the window (rows before it). Used by a caller that reads two ledgers, so both describe the same instants. */
  until?: Date;
  /** Pass `by=route_kind` to `/usage/models` so model-route refusals stay separate from account and probe calls. */
  byRouteKind?: boolean;
}

/**
 * Reads per-app usage from the gateway admin API. Credentials come from ~/.secrets
 * (AIS_GATEWAY_ADMIN_URL, AIS_GATEWAY_ADMIN_TOKEN) or the same env names. Failures
 * come back as a short `error`, never thrown, so a down gateway cannot break `ais usage`
 * or the console.
 */
export async function loadGatewayUsage(days: number, deps: LoadGatewayUsageDeps = {}): Promise<GatewayUsageView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, rows: [] };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/usage?days=${encodeURIComponent(String(days))}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
    });
    if (!res.ok) return { configured: true, rows: [], error: `admin answered ${res.status}` };
    return { configured: true, rows: mapGatewayUsage(await res.json()) };
  } catch {
    return { configured: true, rows: [], error: "admin unreachable" };
  }
}

export interface GatewayIdentityUsageView {
  configured: boolean;
  rows: IdentityUsageRow[];
  error?: string;
}

/** Maps the admin `GET /usage/identities` body to rows, dropping malformed entries. */
export function mapGatewayIdentityUsage(json: unknown): IdentityUsageRow[] {
  const list = (json as { identities?: unknown } | null | undefined)?.identities;
  if (!Array.isArray(list)) return [];
  const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const rows: IdentityUsageRow[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.identity !== "string" || r.identity === "" || typeof r.provider !== "string") continue;
    rows.push({
      provider: r.provider,
      identity: r.identity,
      app: typeof r.app === "string" ? r.app : "",
      inputTokens: n(r.inputTokens),
      outputTokens: n(r.outputTokens),
      cacheReadTokens: n(r.cacheReadTokens),
      cacheWriteTokens: n(r.cacheWriteTokens),
      estCostUsd: n(r.estCostUsd),
      unpricedRequests: n(r.unpricedRequests),
      ...(n(r.unpricedZeroTokenRequests) > 0 ? { unpricedZeroTokenRequests: n(r.unpricedZeroTokenRequests) } : {}),
      requests: n(r.requests),
    });
  }
  return rows;
}

/** Ledger totals per provider and identity since `since`, from the admin API. Failures come back as a short `error`, never thrown. */
export async function loadGatewayIdentityUsage(since: Date, deps: LoadGatewayUsageDeps = {}): Promise<GatewayIdentityUsageView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, rows: [] };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/usage/identities?since=${encodeURIComponent(since.toISOString())}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
    });
    if (!res.ok) return { configured: true, rows: [], error: res.status === 404 ? "gateway admin has no per-identity usage yet (older version)" : `admin answered ${res.status}` };
    return { configured: true, rows: mapGatewayIdentityUsage(await res.json()) };
  } catch {
    return { configured: true, rows: [], error: "admin unreachable" };
  }
}

export interface GatewayModelUsageView {
  /** The active report already includes only billable requests. Keep retired accounts and zero-token requests. */
  ledgerReport?: boolean;
  configured: boolean;
  rows: ModelUsageRow[];
  /** Per-day rows over the same window as `rows`, bucketed in `dailyZone`. Absent when the daily route failed (`dailyError` says why). */
  daily?: ModelDailyUsageRow[];
  dailyZone?: string;
  dailyError?: string;
  error?: string;
}

/** Maps the admin `GET /usage/models/daily` body to rows, dropping malformed entries. */
export function mapGatewayModelDaily(json: unknown): ModelDailyUsageRow[] {
  const list = (json as { days?: unknown } | null | undefined)?.days;
  if (!Array.isArray(list)) return [];
  const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const rows: ModelDailyUsageRow[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.day) || typeof r.identity !== "string" || r.identity === "" || typeof r.provider !== "string") continue;
    rows.push({
      day: r.day,
      provider: r.provider,
      identity: r.identity,
      ...(typeof r.app === "string" ? { app: r.app } : {}),
      ...(typeof r.consumer === "string" && r.consumer !== "" ? { consumer: r.consumer } : {}),
      model: typeof r.model === "string" && r.model !== "" ? r.model : null,
      inputTokens: n(r.inputTokens),
      outputTokens: n(r.outputTokens),
      cacheReadTokens: n(r.cacheReadTokens),
      cacheWriteTokens: n(r.cacheWriteTokens),
      estCostUsd: n(r.estCostUsd),
      unpricedRequests: n(r.unpricedRequests),
      ...(n(r.unpricedZeroTokenRequests) > 0 ? { unpricedZeroTokenRequests: n(r.unpricedZeroTokenRequests) } : {}),
      requests: n(r.requests),
    });
  }
  return rows;
}

export interface LoadGatewayModelUsageDeps extends LoadGatewayUsageDeps {
  /** IANA zone the per-day rows are bucketed in; the same zone the host usage view buckets in. Default UTC. */
  zone?: string;
  now?: () => Date;
  /** Ask the daily route for rows per app (`by=app`). An older admin ignores it and sends rows with apps summed. Default false. */
  byApp?: boolean;
}

export interface GatewayRecentUsageView {
  configured: boolean;
  rows: ModelUsageRow[];
  error?: string;
}

/** Ledger rows per provider, identity, app and model since `since`, each with the time of its newest request (`lastTs`). Never throws. */
export async function loadGatewayRecentUsage(since: Date, deps: LoadGatewayUsageDeps = {}): Promise<GatewayRecentUsageView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, rows: [] };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/usage/models?since=${encodeURIComponent(since.toISOString())}${deps.until ? `&until=${encodeURIComponent(deps.until.toISOString())}` : ""}${deps.byRouteKind ? "&by=route_kind" : ""}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? 8_000),
    });
    if (!res.ok) return { configured: true, rows: [], error: `admin answered ${res.status}` };
    return { configured: true, rows: mapGatewayModelUsage(await res.json()) };
  } catch {
    return { configured: true, rows: [], error: "admin unreachable" };
  }
}

/** One live AIS pool: its name and its allowed, not retired member accounts. */
export interface PoolMembership {
  name: string;
  members: readonly string[];
}

export interface GatewayAppRoutesView {
  configured: boolean;
  /** App name to how the gateway routes it: "pool" (a pool of logins) or "pin" (one login). Apps with an unreadable target are left out. */
  routes: Map<string, "pool" | "pin">;
  /** App name to the provider of the app, which is the provider that the ledger rows of the app carry. Absent when not read. */
  providers?: Map<string, string>;
  /**
   * App name to the name of the AIS pool that the app serves, for the apps whose route is "pool". The admin `GET /apps` target holds
   * no pool name (`{ kind: "pool" }`: the app follows the live pool of its provider), so the console adds the names from the pool
   * registry (`withAppPoolNames`). When the provider has several live pools, this is their names joined with ", ": the fallback for a
   * row that no single pool explains. Absent, or an app left out: the pool name is unknown.
   */
  poolNames?: Map<string, string>;
  /** App name to the live pools of its provider with their allowed members, to pick the pool of the account that served a row. */
  appPools?: Map<string, readonly PoolMembership[]>;
  error?: string;
}

/** Maps the admin `GET /apps` body to the provider of each app. Entries with no name or provider are dropped. */
export function mapGatewayAppProviders(json: unknown): Map<string, string> {
  const list = (json as { apps?: unknown } | null | undefined)?.apps;
  const out = new Map<string, string>();
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (r && typeof r.name === "string" && r.name !== "" && typeof r.provider === "string" && r.provider !== "") out.set(r.name, r.provider);
  }
  return out;
}

/** Maps the admin `GET /apps` body to routes, dropping malformed entries. */
export function mapGatewayAppRoutes(json: unknown): Map<string, "pool" | "pin"> {
  const list = (json as { apps?: unknown } | null | undefined)?.apps;
  const out = new Map<string, "pool" | "pin">();
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    const kind = (r?.target as { kind?: unknown } | null | undefined)?.kind;
    if (!r || typeof r.name !== "string" || r.name === "" || (kind !== "pool" && kind !== "pin")) continue;
    out.set(r.name, kind);
  }
  return out;
}

/** How each gateway app routes (admin `GET /apps`): the app list says if an agent runs through a pool. The pool name is not in it (see `poolNames`). Never throws. */
export async function loadGatewayAppRoutes(deps: LoadGatewayUsageDeps = {}): Promise<GatewayAppRoutesView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, routes: new Map() };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/apps`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(deps.timeoutMs ?? 8_000) });
    if (!res.ok) return { configured: true, routes: new Map(), error: `admin answered ${res.status}` };
    const body = await res.json();
    return { configured: true, routes: mapGatewayAppRoutes(body), providers: mapGatewayAppProviders(body) };
  } catch {
    return { configured: true, routes: new Map(), error: "admin unreachable" };
  }
}

export interface GatewaySessionsView {
  configured: boolean;
  sessions: SessionUsage[];
  /** True when the admin cut the list at its row cap. `sessions` then holds the newest ones only; `totalSessions` still counts all. Set only for a read with no session filter. */
  truncated?: boolean;
  /** The number of sessions the window holds, from the admin `totals` (every session, also those cut from the list). Set only for a read with no session filter. */
  totalSessions?: number;
  /** Groups (session, account) of the window with failed requests and no served request. They are no sessions. */
  failedOnly?: FailedOnlyGroup[];
  error?: string;
}

/** A (session, account) group whose requests all failed (the admin `GET /usage/sessions` `failedOnly` entry). The times are those of its failed requests. */
export interface FailedOnlyGroup {
  sessionKey: string;
  provider: string;
  app: string;
  identity: string;
  project?: string;
  failedRequests: number;
  firstTs: string;
  lastTs: string;
}

/** Maps the `failedOnly` list of the admin `GET /usage/sessions` body, dropping malformed entries. An older admin has none. */
export function mapFailedOnly(json: unknown): FailedOnlyGroup[] {
  const list = (json as { failedOnly?: unknown } | null | undefined)?.failedOnly;
  if (!Array.isArray(list)) return [];
  const out: FailedOnlyGroup[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.sessionKey !== "string" || r.sessionKey === "" || typeof r.provider !== "string" || typeof r.identity !== "string" || r.identity === "") continue;
    if (typeof r.lastTs !== "string" || !Number.isFinite(Date.parse(r.lastTs))) continue;
    const failed = Number(r.failedRequests);
    if (!Number.isFinite(failed) || failed <= 0) continue;
    out.push({ sessionKey: r.sessionKey, provider: r.provider, app: typeof r.app === "string" ? r.app : "", identity: r.identity, ...(typeof r.project === "string" && r.project.trim() !== "" ? { project: r.project.trim() } : {}), failedRequests: failed, firstTs: typeof r.firstTs === "string" ? r.firstTs : r.lastTs, lastTs: r.lastTs });
  }
  return out;
}

/** Maps the admin `GET /usage/sessions` body to sessions, dropping malformed entries. */
export function mapGatewaySessions(json: unknown): SessionUsage[] {
  const list = (json as { sessions?: unknown } | null | undefined)?.sessions;
  if (!Array.isArray(list)) return [];
  const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const out: SessionUsage[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.sessionKey !== "string" || r.sessionKey === "" || typeof r.provider !== "string" || !Array.isArray(r.identities)) continue;
    const identities: SessionUsage["identities"] = [];
    for (const rawId of r.identities) {
      const i = rawId as Record<string, unknown> | null;
      if (!i || typeof i.identity !== "string" || i.identity === "" || typeof i.firstTs !== "string" || typeof i.lastTs !== "string") continue;
      identities.push({
        identity: i.identity,
        turns: n(i.turns),
        inputTokens: n(i.inputTokens),
        outputTokens: n(i.outputTokens),
        cacheReadTokens: n(i.cacheReadTokens),
        cacheWriteTokens: n(i.cacheWriteTokens),
        estCostUsd: n(i.estCostUsd),
        unpricedRequests: n(i.unpricedRequests),
        ...(n(i.unpricedZeroTokenRequests) > 0 ? { unpricedZeroTokenRequests: n(i.unpricedZeroTokenRequests) } : {}),
        failedRequests: n(i.failedRequests),
        toolCalls: n(i.toolCalls),
        toolErrors: n(i.toolErrors),
        models: Array.isArray(i.models) ? i.models.filter((m): m is string => typeof m === "string" && m !== "") : [],
        firstTs: i.firstTs,
        lastTs: i.lastTs,
      });
    }
    if (identities.length === 0) continue;
    // Totals are re-derived from the account entries, so a stray session figure never disagrees with them.
    const sum = (pick: (i: SessionUsage["identities"][number]) => number): number => identities.reduce((t, i) => t + pick(i), 0);
    out.push({
      sessionKey: r.sessionKey,
      provider: r.provider,
      app: typeof r.app === "string" ? r.app : "",
      client: typeof r.client === "string" && r.client !== "" ? r.client : null,
      ...(typeof r.project === "string" && r.project.trim() !== "" ? { project: r.project.trim() } : {}),
      ...(typeof r.node === "string" && r.node !== "" ? { node: r.node } : {}),
      // The first entry is the newest, as the admin sorts them; the field is re-derived so a stray value never disagrees with the list.
      activeIdentity: identities[0]!.identity,
      identities,
      turns: n(r.turns),
      inputTokens: sum((i) => i.inputTokens),
      outputTokens: sum((i) => i.outputTokens),
      cacheReadTokens: sum((i) => i.cacheReadTokens),
      cacheWriteTokens: sum((i) => i.cacheWriteTokens),
      estCostUsd: sum((i) => i.estCostUsd),
      unpricedRequests: sum((i) => i.unpricedRequests),
      ...(sum((i) => i.unpricedZeroTokenRequests ?? 0) > 0 ? { unpricedZeroTokenRequests: sum((i) => i.unpricedZeroTokenRequests ?? 0) } : {}),
      failedRequests: sum((i) => i.failedRequests),
      toolCalls: sum((i) => i.toolCalls),
      toolErrors: sum((i) => i.toolErrors),
      models: [...new Set(identities.flatMap((i) => i.models))].sort(),
      firstTs: typeof r.firstTs === "string" ? r.firstTs : identities[0]!.firstTs,
      lastTs: typeof r.lastTs === "string" ? r.lastTs : identities[0]!.lastTs,
    });
  }
  return out;
}

/** Sessions of the gateway ledger since `since` (admin `GET /usage/sessions`), limited to `sessionKeys` when given. Never throws. */
export async function loadGatewaySessions(since: Date, sessionKeys: string[] = [], deps: LoadGatewayUsageDeps = {}): Promise<GatewaySessionsView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, sessions: [] };
  const doFetch = deps.fetch ?? fetch;
  const base = url.replace(/\/+$/, "");
  const sessions: SessionUsage[] = [];
  let truncated: boolean | undefined;
  let totalSessions: number | undefined;
  const failedOnly: FailedOnlyGroup[] = [];
  const untilPart = deps.until ? `&until=${encodeURIComponent(deps.until.toISOString())}` : "";
  try {
    // At most 500 ids per call (the admin limit); a long list goes in several calls.
    for (let at = 0; at === 0 || at < sessionKeys.length; at += 500) {
      const part = sessionKeys.slice(at, at + 500).map((k) => `&session=${encodeURIComponent(k)}`).join("");
      const res = await doFetch(`${base}/usage/sessions?since=${encodeURIComponent(since.toISOString())}${untilPart}${part}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(deps.timeoutMs ?? 8_000),
      });
      if (!res.ok) return { configured: true, sessions: [], error: res.status === 404 ? "gateway admin has no session ledger yet (older version)" : `admin answered ${res.status}` };
      const body = await res.json();
      sessions.push(...mapGatewaySessions(body));
      failedOnly.push(...mapFailedOnly(body));
      if (sessionKeys.length === 0) {
        const b = body as { truncated?: unknown; totals?: { all?: { sessions?: unknown } } } | null;
        truncated = b?.truncated === true;
        const total = Number(b?.totals?.all?.sessions);
        if (Number.isFinite(total) && total >= 0) totalSessions = total;
      }
    }
    return { configured: true, sessions, ...(truncated !== undefined ? { truncated } : {}), ...(totalSessions !== undefined ? { totalSessions } : {}), ...(failedOnly.length > 0 ? { failedOnly } : {}) };
  } catch {
    return { configured: true, sessions: [], error: "admin unreachable" };
  }
}

export interface GatewayInflightView {
  configured: boolean;
  inflight: InflightRequestRow[];
  /** True when the gateway admin answered 404 (older version without `/usage/inflight`). */
  unsupported?: boolean;
  error?: string;
}

/** Maps the admin `GET /usage/inflight` body to rows, dropping malformed entries. */
export function mapGatewayInflight(json: unknown): InflightRequestRow[] {
  const list = (json as { inflight?: unknown } | null | undefined)?.inflight;
  if (!Array.isArray(list)) return [];
  const rows: InflightRequestRow[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (
      !r ||
      typeof r.requestId !== "string" || r.requestId === "" ||
      typeof r.app !== "string" || r.app === "" ||
      typeof r.provider !== "string" || r.provider === "" ||
      typeof r.identity !== "string" || r.identity === "" ||
      typeof r.startedAt !== "string" || !Number.isFinite(Date.parse(r.startedAt))
    ) {
      continue;
    }
    const heartbeatAt = typeof r.heartbeatAt === "string" && Number.isFinite(Date.parse(r.heartbeatAt)) ? r.heartbeatAt : r.startedAt;
    rows.push({
      requestId: r.requestId,
      replicaId: typeof r.replicaId === "string" ? r.replicaId : "",
      app: r.app,
      provider: r.provider,
      identity: r.identity,
      sessionKey: typeof r.sessionKey === "string" && r.sessionKey !== "" ? r.sessionKey : null,
      model: typeof r.model === "string" && r.model !== "" ? r.model : null,
      ...(typeof r.project === "string" && r.project.trim() !== "" ? { project: r.project.trim() } : {}),
      startedAt: r.startedAt,
      heartbeatAt,
    });
  }
  return rows;
}

export interface GatewayConcurrencyView {
  configured: boolean;
  series: (ConcurrencySeriesResult & { asOf: string }) | null;
  /** True when the gateway admin answered 404 (older version without `/usage/concurrency`). */
  unsupported?: boolean;
  error?: string;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function parseStrictIsoTimestamp(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const match = STRICT_ISO_TIMESTAMP_RE.exec(v);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[8] !== "Z") {
    const offHour = Number(match[10]);
    const offMin = Number(match[11]);
    if (offHour > 23 || offMin > 59) return null;
  }
  // Round-trip calendar fields in UTC to reject impossible dates (e.g. 2026-02-31).
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  utcCheck.setUTCFullYear(year);
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day ||
    utcCheck.getUTCHours() !== hour ||
    utcCheck.getUTCMinutes() !== minute ||
    utcCheck.getUTCSeconds() !== second
  ) {
    return null;
  }
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function isValidIsoTimestamp(v: unknown): v is string {
  return parseStrictIsoTimestamp(v) !== null;
}

/** Maps the admin `GET /usage/concurrency` body into a typed result, returning null if malformed (never fabricates zeros). */
export function mapGatewayConcurrency(json: unknown): (ConcurrencySeriesResult & { asOf: string }) | null {
  const r = json as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== "object" || !Array.isArray(r.buckets)) return null;
  if (typeof r.range !== "string" || typeof r.granularity !== "string") return null;
  const sinceMs = parseStrictIsoTimestamp(r.since);
  const untilMs = parseStrictIsoTimestamp(r.until);
  if (typeof r.since !== "string" || typeof r.until !== "string" || sinceMs === null || untilMs === null || sinceMs > untilMs) return null;
  if (r.asOf !== undefined && !isValidIsoTimestamp(r.asOf)) return null;
  if (!isFiniteNumber(r.bucketMs) || r.bucketMs <= 0) return null;
  if (typeof r.truncated !== "boolean") return null;
  const isTruncated = r.truncated;
  if (isTruncated) {
    const coveredFromMs = parseStrictIsoTimestamp(r.coveredFrom);
    if (coveredFromMs === null || coveredFromMs < sinceMs || coveredFromMs > untilMs) return null;
  } else if (r.coveredFrom !== null && r.coveredFrom !== undefined) {
    const coveredFromMs = parseStrictIsoTimestamp(r.coveredFrom);
    if (coveredFromMs === null || coveredFromMs < sinceMs || coveredFromMs > untilMs) return null;
  }
  if (!isTruncated && r.buckets.length === 0) return null;
  const allowNullSummary = isTruncated && r.buckets.length === 0;
  if (r.rangePeak === null) {
    if (!allowNullSummary) return null;
  } else if (!isFiniteNumber(r.rangePeak) || r.rangePeak < 0) {
    return null;
  }
  if (r.averagePeak === null) {
    if (!allowNullSummary) return null;
  } else if (!isFiniteNumber(r.averagePeak) || r.averagePeak < 0) {
    return null;
  }
  if (!isFiniteNumber(r.totalSessions) || r.totalSessions < 0) return null;
  if (r.rangePeakAt !== null && r.rangePeakAt !== undefined && !isValidIsoTimestamp(r.rangePeakAt)) return null;

  const buckets: ConcurrencyBucket[] = [];
  for (const raw of r.buckets) {
    const b = raw as Record<string, unknown> | null;
    if (!b || !isValidIsoTimestamp(b.ts) || !isValidIsoTimestamp(b.endTs)) return null;
    if (!isFiniteNumber(b.peak) || b.peak < 0) return null;
    if (!isFiniteNumber(b.sessions) || b.sessions < 0) return null;
    if (b.sampled !== undefined && typeof b.sampled !== "boolean") return null;
    buckets.push({
      ts: b.ts,
      endTs: b.endTs,
      peak: Math.round(b.peak),
      sessions: Math.round(b.sessions),
      ...(b.sampled === true ? { sampled: true } : {}),
    });
  }
  return {
    asOf: typeof r.asOf === "string" ? r.asOf : new Date().toISOString(),
    range: r.range as ConcurrencyRange,
    granularity: r.granularity as ConcurrencyGranularity,
    since: r.since,
    until: r.until,
    bucketMs: r.bucketMs,
    rangePeak: r.rangePeak === null ? null : Math.round(r.rangePeak),
    rangePeakAt: typeof r.rangePeakAt === "string" ? r.rangePeakAt : null,
    averagePeak: r.averagePeak === null ? null : Math.round(r.averagePeak * 10) / 10,
    totalSessions: Math.round(r.totalSessions),
    truncated: isTruncated,
    coveredFrom: typeof r.coveredFrom === "string" ? r.coveredFrom : null,
    buckets,
  };
}

/** Reads peak concurrent running agents over time from admin `GET /usage/concurrency`. Never throws. */
export async function loadGatewayConcurrency(
  params: { range: ConcurrencyRange; granularity: ConcurrencyGranularity; provider?: string },
  deps: LoadGatewayUsageDeps = {},
): Promise<GatewayConcurrencyView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, series: null };
  const doFetch = deps.fetch ?? fetch;
  const query = new URLSearchParams({ range: params.range, granularity: params.granularity });
  if (params.provider) query.set("provider", params.provider);
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/usage/concurrency?${query.toString()}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? 12_000),
    });
    if (res.status === 404) return { configured: true, series: null, unsupported: true };
    if (!res.ok) return { configured: true, series: null, error: `admin answered ${res.status}` };
    const mapped = mapGatewayConcurrency(await res.json());
    if (!mapped) return { configured: true, series: null, error: "invalid response from gateway admin" };
    return { configured: true, series: mapped };
  } catch {
    return { configured: true, series: null, error: "admin unreachable" };
  }
}

/** Posts a live-parity running-agent concurrency snapshot to admin `POST /usage/concurrency/sample`. Never throws. */
export async function postGatewayConcurrencySample(
  sample: { sampledAt?: string; total: number; byProvider?: Record<string, number> },
  deps: LoadGatewayUsageDeps = {},
): Promise<{ ok: boolean; error?: string; configured: boolean }> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { ok: false, configured: false, error: "gateway admin is not configured" };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/usage/concurrency/sample`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(sample),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 8_000),
    });
    if (!res.ok) return { ok: false, configured: true, error: `admin answered ${res.status}` };
    return { ok: true, configured: true };
  } catch {
    return { ok: false, configured: true, error: "admin unreachable" };
  }
}

/** Live in-flight model requests across gateway replicas (admin `GET /usage/inflight`). Never throws. */
export async function loadGatewayInflight(deps: LoadGatewayUsageDeps = {}): Promise<GatewayInflightView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, inflight: [] };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/usage/inflight`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? 8_000),
    });
    if (res.status === 404) return { configured: true, inflight: [], unsupported: true };
    if (!res.ok) return { configured: true, inflight: [], error: `admin answered ${res.status}` };
    return { configured: true, inflight: mapGatewayInflight(await res.json()) };
  } catch {
    return { configured: true, inflight: [], error: "admin unreachable" };
  }
}

/** Maps the admin `GET /usage/models` body to rows, dropping malformed entries. A missing model stays null (its tokens still count). */
export function mapGatewayModelUsage(json: unknown): ModelUsageRow[] {
  const list = (json as { models?: unknown } | null | undefined)?.models;
  if (!Array.isArray(list)) return [];
  const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const rows: ModelUsageRow[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.identity !== "string" || r.identity === "" || typeof r.provider !== "string") continue;
    const rk: RouteKind | null | undefined =
      r.routeKind === "model" || r.routeKind === "account" || r.routeKind === "side"
        ? r.routeKind
        : r.routeKind === null
          ? null
          : undefined;
    rows.push({
      provider: r.provider,
      identity: r.identity,
      app: typeof r.app === "string" ? r.app : "",
      model: typeof r.model === "string" && r.model !== "" ? r.model : null,
      ...(rk !== undefined ? { routeKind: rk } : {}),
      inputTokens: n(r.inputTokens),
      outputTokens: n(r.outputTokens),
      cacheReadTokens: n(r.cacheReadTokens),
      cacheWriteTokens: n(r.cacheWriteTokens),
      estCostUsd: n(r.estCostUsd),
      unpricedRequests: n(r.unpricedRequests),
      ...(n(r.unpricedZeroTokenRequests) > 0 ? { unpricedZeroTokenRequests: n(r.unpricedZeroTokenRequests) } : {}),
      requests: n(r.requests),
      ...(typeof r.firstTs === "string" ? { firstTs: r.firstTs } : {}),
      ...(typeof r.lastTs === "string" ? { lastTs: r.lastTs } : {}),
    });
  }
  return rows;
}

/**
 * Ledger totals per provider, identity, app and model over the last `days`, plus the per-day split, from the admin API.
 * Both reads use one fixed `since`, so day sums equal the totals. A failed totals read is the view's `error`; a failed
 * daily read only sets `dailyError` (the totals still show, without day history). Never throws.
 */
export async function loadGatewayModelUsage(days: number, deps: LoadGatewayModelUsageDeps = {}): Promise<GatewayModelUsageView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, rows: [] };
  const doFetch = deps.fetch ?? fetch;
  const base = url.replace(/\/+$/, "");
  // A minute inside the admin's 90-day bound, so clock skew between the console and the gateway never gives a 400.
  const since = encodeURIComponent(new Date((deps.until ?? deps.now?.() ?? new Date()).getTime() - days * 86400_000 + 60_000).toISOString());
  const window = `since=${since}${deps.until ? `&until=${encodeURIComponent(deps.until.toISOString())}` : ""}`;
  const zone = deps.zone ?? "UTC";
  const get = (path: string) => doFetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
    ...(deps.admin ? { redirect: "error" } : {}),
  });
  try {
    const [res, dailyRes] = await Promise.all([
      get(`/usage/models?${window}`),
      get(`/usage/models/daily?${window}&tz=${encodeURIComponent(zone)}${deps.byApp ? "&by=app" : ""}`).catch(() => undefined),
    ]);
    if (!res.ok) return { configured: true, rows: [], error: res.status === 404 ? "gateway admin has no per-model usage yet (older version)" : `admin answered ${res.status}` };
    const rows = mapGatewayModelUsage(await res.json());
    if (dailyRes?.ok) return { configured: true, rows, daily: mapGatewayModelDaily(await dailyRes.json()), dailyZone: zone };
    return { configured: true, rows, dailyError: !dailyRes ? "admin unreachable" : dailyRes.status === 404 ? "gateway admin has no per-day usage yet (older version)" : `admin answered ${dailyRes.status}` };
  } catch {
    return { configured: true, rows: [], error: "admin unreachable" };
  }
}

export interface GatewayUsageHistoryView {
  configured: boolean;
  /** Rows of the three sources, kept apart by `source`: they are different cuts of the same usage and are never summed together. */
  rows: UsageHistoryRow[];
  error?: string;
}

/** The sources of imported host history the console reads. */
export const USAGE_HISTORY_SOURCES = ["host-snapshot-models", "host-snapshot-daily", "host-snapshot-daily-tokens"] as const;

/** Maps the admin `GET /usage/history` body to rows, dropping malformed entries. */
export function mapGatewayUsageHistory(json: unknown): UsageHistoryRow[] {
  const list = (json as { history?: unknown } | null | undefined)?.history;
  if (!Array.isArray(list)) return [];
  const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  const rows: UsageHistoryRow[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.source !== "string" || typeof r.provider !== "string" || typeof r.identity !== "string" || r.identity === "") continue;
    rows.push({
      source: r.source,
      generation: typeof r.generation === "string" ? r.generation : "",
      provider: r.provider,
      identity: r.identity,
      day: str(r.day),
      model: str(r.model),
      inputTokens: n(r.inputTokens),
      outputTokens: n(r.outputTokens),
      cacheReadTokens: n(r.cacheReadTokens),
      cacheWriteTokens: n(r.cacheWriteTokens),
      messages: n(r.messages),
      estCostUsd: n(r.estCostUsd),
      firstDay: str(r.firstDay),
      lastDay: str(r.lastDay),
      zone: typeof r.zone === "string" && r.zone !== "" ? r.zone : "UTC",
    });
  }
  return rows;
}

/**
 * Reads the latest generation of each imported host history source from the gateway admin API (read-only GETs, one per
 * source). Never throws: a failed read is the view's `error`, never a partial answer.
 */
export async function loadGatewayUsageHistory(deps: LoadGatewayUsageDeps = {}): Promise<GatewayUsageHistoryView> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false, rows: [] };
  const doFetch = deps.fetch ?? fetch;
  const base = url.replace(/\/+$/, "");
  try {
    const rows: UsageHistoryRow[] = [];
    for (const source of USAGE_HISTORY_SOURCES) {
      const res = await doFetch(`${base}/usage/history?source=${encodeURIComponent(source)}&generation=latest`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000) });
      if (!res.ok) return { configured: true, rows: [], error: res.status === 404 ? "gateway admin has no usage history yet (older version)" : `admin answered ${res.status}` };
      rows.push(...mapGatewayUsageHistory(await res.json()));
    }
    return { configured: true, rows };
  } catch {
    return { configured: true, rows: [], error: "admin unreachable" };
  }
}
