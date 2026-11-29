import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { loadAll } from "../cli/identities/resolve-tool.ts";
import { pushLoginFile, type OwnerPushOptions } from "../gateway/owner-store-push.ts";
import { memberStoreRoot } from "../identities/gateway-members.ts";
import { clearGeminiRevoked, geminiFingerprint, geminiLoginStatus, GEMINI_PROVIDER, isGeminiIdentityName, listGeminiIdentities, readGeminiGrant, writeGeminiGrant, type GeminiGrant } from "../identities/gemini-grant.ts";
import { buildAuthorizeUrl, exchangeAuthorizationCode, fetchAccountEmail, generatePkce, GeminiLoginError, loadCodeAssist, loadGeminiClient, parsePastedCode, type FetchLike, type GeminiClient, type Pkce } from "../identities/gemini-oauth.ts";
import { isRetired } from "../identities/retired.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import { findIdentityByNameOrAlias } from "../identities/store.ts";
import { HttpError, type AuthEntryDto, type LoginFlowDto, type LoginFlowStatus } from "./types.ts";

/**
 * The console's Google One AI (Antigravity) sign-in. Unlike claude and codex there is no real CLI to run, so the console does
 * the OAuth code flow itself (src/identities/gemini-oauth.ts): it builds the PKCE URL, the owner approves in a browser on
 * any device and pastes back the address the browser lands on (http://localhost:51121/oauth-callback?..., which cannot load) or the
 * bare code. No listener is opened. The flow is single use: the first valid paste claims it, and it ends after 15 minutes.
 *
 * The grant lands in the gateway member store under the identity (one credential per identity and provider) and is pushed to
 * the PostgreSQL credential store like a claude or codex login. Flows share the LoginFlowDto shape, so the Auth page reuses its
 * dialog. Nothing here logs or returns a token, a code, a verifier or the client secret.
 */

export const GEMINI_FLOW_TIMEOUT_MS = 15 * 60_000;

export const GEMINI_INSTRUCTION =
  "Open the URL and sign in with the Google account that holds the Google One AI plan. Your browser then lands on a page that cannot load (an address starting with http://localhost:51121). Copy that full address from the address bar and paste it below. The bare code also works.";

export interface GeminiLoginDeps {
  now?: () => number;
  fetchImpl?: FetchLike;
  loadClient?: () => Promise<GeminiClient>;
  /** Member store root (default: the process's). */
  root?: string;
  /** Names of the identities a login may be stored for, canonicalised. Default: every non-retired, non-pool identity of every registry. */
  resolveIdentity?: (name: string) => Promise<string>;
  /** Hands the written grant to the credential store (default pushLoginFile). */
  persist?: (identity: string, path: string) => Promise<{ ok: boolean; note: string }>;
  persistOptions?: Pick<OwnerPushOptions, "store" | "config" | "env" | "secretsPath" | "home">;
  pkce?: () => Pkce;
  flowTimeoutMs?: number;
  keepEndedMs?: number;
}

interface FlowRecord {
  dto: LoginFlowDto;
  verifier: string;
  state: string;
  /** Set by the first valid paste, before anything is awaited: a second paste is refused. */
  claimed: boolean;
  deadline: number;
  timeout?: ReturnType<typeof setTimeout>;
}

/** Default identity resolution: the name or alias in any registry; retired identities and pools are refused. */
export async function resolveGeminiIdentity(name: string): Promise<string> {
  if (!isGeminiIdentityName(name)) throw new HttpError(400, "the identity name is not valid");
  const loaded = await loadAll();
  let canonical: string | undefined;
  for (const { file } of loaded) {
    const found = findIdentityByNameOrAlias(file.identities, name);
    if (!found) continue;
    if (isRetired(found)) throw new HttpError(409, `identity "${name}" is retired; unretire it first`);
    if (isSwapPool(found)) throw new HttpError(409, `"${name}" is a swap pool; pools hold no account login`);
    canonical = canonical ?? found.name;
  }
  if (!canonical) throw new HttpError(404, `identity "${name}" is not in any registry`);
  return canonical;
}

export class GeminiLoginManager {
  private readonly flows = new Map<string, FlowRecord>();
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly keepEndedMs: number;

  constructor(private readonly deps: GeminiLoginDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.flowTimeoutMs ?? GEMINI_FLOW_TIMEOUT_MS;
    this.keepEndedMs = deps.keepEndedMs ?? 30 * 60_000;
  }

  has(flowId: string): boolean {
    return this.flows.has(flowId);
  }

  list(): LoginFlowDto[] {
    this.prune();
    return [...this.flows.values()].map((r) => this.view(r)).sort((a, b) => Number(a.endedAt !== undefined) - Number(b.endedAt !== undefined) || a.startedAt.localeCompare(b.startedAt));
  }

  get(flowId: string): LoginFlowDto {
    return this.view(this.record(flowId));
  }

  async start(identityName: string): Promise<LoginFlowDto> {
    const identity = await (this.deps.resolveIdentity ?? resolveGeminiIdentity)(identityName);
    for (const r of this.flows.values()) {
      if (r.dto.endedAt === undefined && r.dto.identity === identity) throw new HttpError(409, `a Google One AI sign-in for "${identity}" is already running`);
    }
    let client: GeminiClient;
    try {
      client = await (this.deps.loadClient ?? (() => loadGeminiClient()))();
    } catch (err) {
      if (err instanceof GeminiLoginError) throw new HttpError(503, err.message);
      throw err;
    }
    const pkce = (this.deps.pkce ?? generatePkce)();
    const startedMs = this.now();
    const iso = new Date(startedMs).toISOString();
    const record: FlowRecord = {
      dto: {
        flowId: randomUUID(),
        toolName: "gemini",
        identity,
        status: "waiting",
        mode: "oauth",
        authUrl: buildAuthorizeUrl(client.clientId, pkce),
        instruction: GEMINI_INSTRUCTION,
        acceptsPaste: true,
        startedAt: iso,
        updatedAt: iso,
      },
      verifier: pkce.verifier,
      state: pkce.state,
      claimed: false,
      deadline: startedMs + this.timeoutMs,
    };
    record.timeout = setTimeout(() => this.expire(record), this.timeoutMs);
    record.timeout.unref?.();
    this.flows.set(record.dto.flowId, record);
    this.prune();
    return this.view(record);
  }

  /** The pasted address or code. A bad paste is a 400 and leaves the flow open; a good one claims it. The answer is the finished flow. */
  async submit(flowId: string, pasted: string): Promise<LoginFlowDto> {
    const record = this.record(flowId);
    if (record.dto.endedAt !== undefined) throw new HttpError(409, `the sign-in already ${record.dto.status}`);
    if (record.claimed) throw new HttpError(409, "this sign-in already took a code (a code works once); start again if it failed");
    if (this.now() >= record.deadline) {
      this.expire(record);
      return this.view(record);
    }
    let code: string;
    try {
      code = parsePastedCode(pasted, record.state);
    } catch (err) {
      if (err instanceof GeminiLoginError) throw new HttpError(400, err.message);
      throw err;
    }
    record.claimed = true;
    if (record.timeout) clearTimeout(record.timeout);
    this.update(record, "callback");
    try {
      await this.complete(record, code);
    } catch (err) {
      const e = err instanceof GeminiLoginError ? err : new GeminiLoginError("exchange_failed", "the sign-in failed");
      this.end(record, "failed", e.message, e.code);
    }
    return this.view(record);
  }

  cancel(flowId: string): LoginFlowDto {
    const record = this.record(flowId);
    if (record.dto.endedAt === undefined) this.end(record, "cancelled");
    return this.view(record);
  }

  stop(): void {
    for (const r of this.flows.values()) {
      if (r.timeout) clearTimeout(r.timeout);
      if (r.dto.endedAt === undefined && !r.claimed) this.end(r, "cancelled");
    }
  }

  /** Auth page rows: one per stored Google One AI login. A dead login reads "expired" and offers the sign-in again. */
  async authEntries(): Promise<AuthEntryDto[]> {
    const root = this.deps.root ?? memberStoreRoot();
    const entries: AuthEntryDto[] = [];
    for (const identity of await listGeminiIdentities(root)) {
      const status = await geminiLoginStatus(identity, root, this.now());
      if (!status) continue;
      const plan = status.tier?.name ?? status.tier?.id;
      const account = [status.email, plan].filter(Boolean).join(", ");
      const dead = status.state === "needs_signin";
      entries.push({
        toolName: "gemini",
        identity,
        kind: "oauth",
        state: dead ? "expired" : "ok",
        detail: dead
          ? `Google rejected the saved login (${status.revoked?.code ?? "invalid_grant"}, ${status.fingerprint}): sign in again`
          : `${account ? `${account}; ` : ""}login ${status.fingerprint}; the gateway renews the access token itself`,
        fixable: ["login"],
        expiresAt: status.expiresAt,
      });
    }
    return entries;
  }

  private async complete(record: FlowRecord, code: string): Promise<void> {
    const client = await (this.deps.loadClient ?? (() => loadGeminiClient()))();
    const net = { ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}), now: this.now };
    const tokens = await exchangeAuthorizationCode(client, code, record.verifier, net);
    if (!tokens.refreshToken) throw new GeminiLoginError("no_refresh_token", "Google returned no refresh token; remove this app's access in the Google account permissions page and sign in again");
    const info = await loadCodeAssist(tokens.accessToken, this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {});
    const email = await fetchAccountEmail(tokens.accessToken, this.deps.fetchImpl);
    const root = this.deps.root ?? memberStoreRoot();
    const previous = await readGeminiGrant(record.dto.identity, root);
    const grant: GeminiGrant = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      projectId: info.projectId,
      ...(info.tier ? { tier: info.tier } : {}),
      ...(email ? { email } : {}),
      mintedAt: this.now(),
    };
    let path: string;
    try {
      path = await writeGeminiGrant(record.dto.identity, grant, root);
      await clearGeminiRevoked(record.dto.identity, root);
    } catch {
      throw new GeminiLoginError("store_failed", "signed in, but the login could not be written to the member store");
    }
    const persist = this.deps.persist ?? ((identity, p) => pushLoginFile(`${GEMINI_PROVIDER}/${identity}`, p, { root, ...(this.deps.persistOptions ?? {}), home: this.deps.persistOptions?.home ?? homedir() }));
    const pushed = await persist(record.dto.identity, path).catch(() => ({ ok: false, note: "the store push failed" }));
    const fp = geminiFingerprint(tokens.refreshToken);
    const change = previous && previous.email && email && previous.email !== email ? { from: previous.email, to: email } : undefined;
    record.dto.gateway = pushed.ok
      ? { outcome: "adopted", message: `${record.dto.identity} signed in with Google One AI (login ${fp}); the gateway store holds the login`, ...(change ? { accountChange: change } : {}) }
      : { outcome: "error", message: `signed in (login ${fp}), but the gateway store did not take it: ${pushed.note}` };
    if (!pushed.ok) record.dto.note = record.dto.gateway.message;
    this.end(record, "completed");
  }

  private expire(record: FlowRecord): void {
    if (record.dto.endedAt === undefined && !record.claimed) this.end(record, "failed", "the sign-in timed out after 15 minutes; start again", "expired_flow");
  }

  private end(record: FlowRecord, status: LoginFlowStatus, error?: string, errorCode?: string): void {
    if (record.timeout) clearTimeout(record.timeout);
    record.dto.status = status;
    if (error) record.dto.error = error;
    if (errorCode) record.dto.errorCode = errorCode;
    record.dto.acceptsPaste = false;
    record.dto.updatedAt = new Date(this.now()).toISOString();
    record.dto.endedAt = record.dto.updatedAt;
  }

  private update(record: FlowRecord, status: LoginFlowStatus): void {
    record.dto.status = status;
    record.dto.updatedAt = new Date(this.now()).toISOString();
  }

  private record(flowId: string): FlowRecord {
    const r = this.flows.get(flowId);
    if (!r) throw new HttpError(404, `unknown login flow "${flowId}"`);
    return r;
  }

  private view(record: FlowRecord): LoginFlowDto {
    // A flow past its deadline reads as timed out even when the timer has not run yet.
    if (record.dto.endedAt === undefined && !record.claimed && this.now() >= record.deadline) this.expire(record);
    return { ...record.dto };
  }

  private prune(): void {
    const cutoff = new Date(this.now() - this.keepEndedMs).toISOString();
    for (const [id, r] of this.flows) if (r.dto.endedAt !== undefined && r.dto.endedAt < cutoff) this.flows.delete(id);
  }
}

/** The surface app.ts needs, so tests can inject a fake. */
export type GeminiLoginManagerLike = Pick<GeminiLoginManager, "has" | "list" | "get" | "start" | "submit" | "cancel" | "authEntries">;

