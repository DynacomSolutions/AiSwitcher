import { randomUUID, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import { refreshFingerprints } from "../gateway/home-mirror.ts";
import { recordLoginReplaced, replacedMarkerPath } from "../gateway/login-replaced.ts";
import { pushLoginFile, type OwnerPushOptions } from "../gateway/owner-store-push.ts";
import { memberStoreRoot } from "../identities/gateway-members.ts";
import { GEMINI_POOL_NAME } from "../identities/pool/gemini-pool.ts";
import { classifyGeminiIdentity, isGeminiIdentityExcluded } from "../identities/gemini-eligibility.ts";
import { listGeminiRegistered, type GeminiRegisteredAccount } from "../identities/gemini-registry.ts";
import { clearGeminiRevoked, geminiBlockedMarker, geminiBlockedPath, geminiFingerprint, geminiGrantPath, geminiLoginStatus, geminiStatusFromGrant, GEMINI_PROVIDER, isGeminiIdentityName, listGeminiBlockedIdentities, listGeminiIdentities, parseGeminiGrant, readGeminiBlocked, readGeminiGrant, writeGeminiBlocked, writeGeminiGrant, type GeminiBlocked, type GeminiGrant, type GeminiLoginStatus } from "../identities/gemini-grant.ts";
import { isRetired } from "../identities/retired.ts";
import {
  ANTIGRAVITY_REDIRECT_URI,
  buildAuthorizeUrl,
  buildUltraAuthorizeUrl,
  exchangeAuthorizationCode,
  exchangeUltraAuthorizationCode,
  fetchAccountEmail,
  GEMINI_CLIENT_ID_ENV,
  GEMINI_CLIENT_SECRET_ENV,
  GEMINI_ULTRA_CLIENT_ID_ENV,
  GEMINI_ULTRA_CLIENT_SECRET_ENV,
  GEMINI_ULTRA_REDIRECT_URI,
  generateDpopKey,
  generateNonce,
  generatePkce,
  GeminiLoginError,
  isGoogleBlock,
  loadCodeAssist,
  loadGeminiClient,
  loadGeminiUltraClient,
  parsePastedCode,
  type DpopJwk,
  type FetchLike,
  type GeminiClient,
  type GeminiRoute,
  type Pkce,
} from "../identities/gemini-oauth.ts";
import { gatewayModeActive, gatewayRegistryIdentity, putGatewayCredential, readGatewayGeminiAccounts, readGatewayRow, type GatewayRegistryDeps } from "./gateway-registry.ts";
import { HttpError, type AuthEntryDto, type LoginFlowDto, type LoginFlowStatus, type OAuthCallbackParams } from "./types.ts";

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

export const GEMINI_DIRECT_CALLBACK_INSTRUCTION =
  "Open the URL and sign in with the Google account that holds the Google One AI plan. Your browser returns to AIS Console automatically. If you sign in on another device, paste the redirect URL or bare code below.";

export const GEMINI_ULTRA_INSTRUCTION =
  "Open the URL and sign in with the Google account that holds the Google AI Ultra plan. Your browser then lands on a page that cannot load (an address starting with http://localhost:51121). Copy that full address from the address bar and paste it below. The bare code also works.";

export const GEMINI_ULTRA_DIRECT_CALLBACK_INSTRUCTION =
  "Open the URL and sign in with the Google account that holds the Google AI Ultra plan. Your browser returns to AIS Console automatically. If you sign in on another device, paste the redirect URL or bare code below.";

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export interface GeminiLoginDeps {
  now?: () => number;
  fetchImpl?: FetchLike;
  loadClient?: () => Promise<GeminiClient>;
  loadUltraClient?: () => Promise<GeminiClient>;
  generateDpopKey?: () => Promise<DpopJwk>;
  nonce?: () => string;
  /** Member store root (default: the process's). */
  root?: string;
  /** The accounts of the Gemini account registry (the Console's "Add account"). Default: the registry file. They are listed before their first sign-in. */
  registered?: () => Promise<GeminiRegisteredAccount[]>;
  /** Test override for Gemini identity resolution. */
  resolveIdentity?: (name: string) => Promise<string>;
  /** True when a stored login must not be listed (its identity is retired or a pool). Default: the registries (isGeminiIdentityExcluded). */
  excluded?: (identity: string) => Promise<boolean>;
  /** Hands a written file to the credential store (default pushLoginFile): the grant (kind login) or a marker beside it (kind marker). */
  persist?: (identity: string, path: string, kind: "login" | "marker") => Promise<{ ok: boolean; note: string }>;
  persistOptions?: Pick<OwnerPushOptions, "store" | "config" | "env" | "secretsPath" | "home">;
  /**
   * Gateway mode (src/server/gateway-registry.ts): the grant and its markers go straight into the PostgreSQL store, and the previous
   * grant is read from the store. Nothing is written to this process's disk, and a store that does not take a row fails the sign-in
   * loudly. Absent: the process settings decide. `persist`, when given, selects the file path instead (tests of the file path).
   */
  gatewayStore?: GatewayRegistryDeps;
  pkce?: () => Pkce;
  /** Called after a sign-in that the gateway store took (the gateway apps trigger). Must not throw; the flow does not wait for it. */
  onSignedIn?: (provider: string, identity: string) => void;
  flowTimeoutMs?: number;
  keepEndedMs?: number;
}

interface FlowRecord {
  dto: LoginFlowDto;
  route: GeminiRoute;
  verifier: string;
  state: string;
  redirectUri: string;
  dpopKey?: DpopJwk;
  nonce?: string;
  gatewayStore?: GatewayRegistryDeps;
  /** Set by the first valid paste or callback, before anything is awaited: a second attempt is refused. */
  claimed: boolean;
  deadline: number;
  timeout?: ReturnType<typeof setTimeout>;
}

/**
 * Default identity resolution: the name or alias in the Gemini account registry (the accounts that the Console added, a store row).
 * A name that the registry holds live is usable. A retired one is refused, and so is a name the registry does not hold (gemini-eligibility.ts).
 */
export async function resolveGeminiIdentity(name: string, gatewayStore?: GatewayRegistryDeps): Promise<string> {
  if (name === GEMINI_POOL_NAME) throw new HttpError(400, `"${GEMINI_POOL_NAME}" is the name of the Gemini pool; a login cannot use it`);
  if (!isGeminiIdentityName(name)) throw new HttpError(400, "the identity name is not valid");
  if (gatewayStore) {
    const { identity } = await gatewayRegistryIdentity(GEMINI_PROVIDER, name, gatewayStore);
    if (!isGeminiIdentityName(identity.name)) throw new HttpError(400, "the identity name is not valid");
    return identity.name;
  }
  const v = await classifyGeminiIdentity(name);
  if (v.verdict === "retired") throw new HttpError(409, `identity "${name}" is retired; unretire it first`);
  if (v.verdict === "pool") throw new HttpError(409, `"${name}" is a swap pool; pools hold no account login`);
  if (v.verdict === "unknown") throw new HttpError(404, `identity "${name}" is not in any registry`);
  return v.name;
}

/** The console text for an identity Google blocked. Times are ISO; nothing here is secret. */
function blockedDetail(b: GeminiBlocked): string {
  const why = b.suspended ? "suspended" : b.code === "precondition_failed" ? "account refused, HTTP 412" : "terms violation, HTTP 403";
  return `blocked by Google (${why}) at ${b.at}: the gateway makes no more calls for this account; a later successful sign-in clears it`;
}

function authEntry(identity: string, status: GeminiLoginStatus | undefined, blocked: GeminiBlocked | undefined, fromStore: boolean): AuthEntryDto {
  const base: Pick<AuthEntryDto, "toolName" | "identity" | "kind" | "fixable"> = { toolName: "gemini", identity, kind: "oauth", fixable: ["login"] };
  if (!status) {
    return blocked
      ? { ...base, state: "expired", detail: blockedDetail(blocked) }
      : { ...base, state: "missing", detail: "no Google One AI login yet: sign in to add it to the agent-pool" };
  }
  const routeLabel = status.route === "google-ai-plan" ? "Google AI Ultra" : "Antigravity";
  const plan = status.tier?.name ?? status.tier?.id;
  const account = [status.email, plan && plan !== routeLabel ? plan : undefined, routeLabel].filter(Boolean).join(", ");
  let detail: string;
  if (status.state === "blocked") detail = blockedDetail(status.blocked!);
  else if (status.state === "needs_signin") detail = `Google rejected the saved ${routeLabel} login (${status.revoked?.code ?? "invalid_grant"}, ${status.fingerprint}): sign in again`;
  else if (status.state === "expired") {
    const envHint = status.route === "google-ai-plan"
      ? `${GEMINI_ULTRA_CLIENT_ID_ENV}/${GEMINI_ULTRA_CLIENT_SECRET_ENV} (or ~/.ais/config/gemini-ultra-oauth.json)`
      : `${GEMINI_CLIENT_ID_ENV}/${GEMINI_CLIENT_SECRET_ENV} (or ~/.ais/config/gemini-oauth.json)`;
    const source = fromStore ? "" : ". This view reads the console host's copy of the member store, which is current only with store sync";
    detail = `access token expired at ${status.expiresAt}: the gateway keep-alive is not renewing; check ${envHint} on the gateway pods${source}`;
  } else {
    detail = `${account ? `${account}; ` : ""}login ${status.fingerprint}; the gateway renews the access token itself`;
  }
  return { ...base, state: status.state === "ok" ? "ok" : "expired", detail, expiresAt: status.expiresAt, route: status.route };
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

  private async activeStore(gw = this.deps.gatewayStore ?? {}): Promise<GatewayRegistryDeps | undefined> {
    return !this.deps.persist && await gatewayModeActive(gw) ? gw : undefined;
  }

  async start(identityName: string, opts?: { redirectUri?: string; route?: GeminiRoute }, gatewayStore?: GatewayRegistryDeps): Promise<LoginFlowDto> {
    const store = await this.activeStore(gatewayStore);
    const identity = await (this.deps.resolveIdentity ?? resolveGeminiIdentity)(identityName, store);
    const route: GeminiRoute = opts?.route ?? "antigravity";
    for (const r of this.flows.values()) {
      if (r.dto.endedAt === undefined && r.dto.identity === identity) throw new HttpError(409, `a Google One AI sign-in for "${identity}" is already running`, undefined, { flowId: r.dto.flowId });
    }
    let client: GeminiClient;
    try {
      client = await (route === "google-ai-plan"
        ? (this.deps.loadUltraClient ?? (() => loadGeminiUltraClient()))()
        : (this.deps.loadClient ?? (() => loadGeminiClient()))());
    } catch (err) {
      if (err instanceof GeminiLoginError) throw new HttpError(503, err.message);
      throw err;
    }
    const pkce = (this.deps.pkce ?? generatePkce)();
    const defaultRedirect = route === "google-ai-plan" ? GEMINI_ULTRA_REDIRECT_URI : ANTIGRAVITY_REDIRECT_URI;
    const redirectUri = opts?.redirectUri ?? defaultRedirect;
    const directCallback = opts?.redirectUri !== undefined && opts.redirectUri !== defaultRedirect;
    const dpopKey = route === "google-ai-plan" ? await (this.deps.generateDpopKey ?? generateDpopKey)() : undefined;
    const nonce = route === "google-ai-plan" ? (this.deps.nonce ?? generateNonce)() : undefined;
    const authUrl = route === "google-ai-plan"
      ? buildUltraAuthorizeUrl(client.clientId, pkce, nonce!, redirectUri)
      : buildAuthorizeUrl(client.clientId, pkce, redirectUri);
    const instruction = route === "google-ai-plan"
      ? (directCallback ? GEMINI_ULTRA_DIRECT_CALLBACK_INSTRUCTION : GEMINI_ULTRA_INSTRUCTION)
      : (directCallback ? GEMINI_DIRECT_CALLBACK_INSTRUCTION : GEMINI_INSTRUCTION);
    const startedMs = this.now();
    const iso = new Date(startedMs).toISOString();
    const record: FlowRecord = {
      dto: {
        flowId: randomUUID(),
        toolName: "gemini",
        identity,
        status: "waiting",
        mode: "oauth",
        authUrl,
        instruction,
        acceptsPaste: true,
        ...(directCallback ? { directCallback: true } : {}),
        startedAt: iso,
        updatedAt: iso,
      },
      route,
      verifier: pkce.verifier,
      state: pkce.state,
      redirectUri,
      ...(store ? { gatewayStore: store } : {}),
      ...(dpopKey ? { dpopKey } : {}),
      ...(nonce ? { nonce } : {}),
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
      code = parsePastedCode(pasted, record.state, record.redirectUri);
    } catch (err) {
      if (err instanceof GeminiLoginError) throw new HttpError(400, err.message);
      throw err;
    }
    return this.claimAndComplete(record, code);
  }

  /** Completes a matching flow from GET /auth/callback by constant-time state lookup. Returns undefined when no flow holds this state. */
  async handleCallback(params: OAuthCallbackParams): Promise<LoginFlowDto | undefined> {
    if (!params.state) return undefined;
    let matched: FlowRecord | undefined;
    for (const r of this.flows.values()) {
      if (safeEqual(r.state, params.state)) {
        matched = r;
        break;
      }
    }
    if (!matched) return undefined;
    if (matched.dto.endedAt !== undefined) throw new HttpError(409, `the sign-in already ${matched.dto.status}`);
    if (matched.claimed) throw new HttpError(409, "this sign-in already took a code (a code works once); start again if it failed");
    if (this.now() >= matched.deadline) {
      this.expire(matched);
      throw new HttpError(400, "the sign-in timed out after 15 minutes; start again");
    }
    if (params.error) throw new HttpError(400, "Google reported that the sign-in was refused or cancelled; start again");
    if (!params.code) throw new HttpError(400, "the callback has no authorisation code; start again");
    return this.claimAndComplete(matched, params.code);
  }

  private async claimAndComplete(record: FlowRecord, code: string): Promise<LoginFlowDto> {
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

  /**
   * Auth page rows: one per stored Google One AI login (and per identity Google blocked, even with no login stored), then one
   * "missing" row for each account of the Gemini account registry that has neither, so its card offers the sign-in. Retired
   * identities and pools are excluded. Gateway mode uses the store directly. A dead, blocked or
   * past-expiry login reads "expired" with the reason and offers the sign-in again.
   */
  async authEntries(gatewayStore?: GatewayRegistryDeps): Promise<AuthEntryDto[]> {
    const store = await this.activeStore(gatewayStore);
    if (store) {
      const { identities, logins } = await readGatewayGeminiAccounts(store);
      return identities.filter((identity) => !isRetired(identity) && !identity.swapPool && isGeminiIdentityName(identity.name))
        .map(({ name }) => {
          const login = logins.get(name);
          const status = login?.grant ? geminiStatusFromGrant(name, login.grant, login.revoked, login.blocked, this.now()) : undefined;
          return authEntry(name, status, login?.blocked, true);
        }).sort((a, b) => a.identity.localeCompare(b.identity));
    }
    const root = this.deps.root ?? memberStoreRoot();
    const excluded = this.deps.excluded ?? ((identity: string) => isGeminiIdentityExcluded(identity));
    const names = [...new Set([...(await listGeminiIdentities(root)), ...(await listGeminiBlockedIdentities(root))])].sort();
    const entries: AuthEntryDto[] = [];
    for (const identity of names) {
      if (await excluded(identity).catch(() => false)) continue;
      const status = await geminiLoginStatus(identity, root, this.now());
      const blocked = status ? status.blocked : await readGeminiBlocked(identity, root);
      if (status || blocked) entries.push(authEntry(identity, status, blocked, false));
    }
    const shown = new Set(entries.map((e) => e.identity));
    const seen = new Set(names);
    for (const account of await (this.deps.registered ?? (() => listGeminiRegistered()))().catch(() => [])) {
      if (shown.has(account.name) || seen.has(account.name) || !isGeminiIdentityName(account.name)) continue;
      if (await excluded(account.name).catch(() => false)) continue;
      entries.push(authEntry(account.name, undefined, undefined, false));
    }
    return entries.sort((a, b) => a.identity.localeCompare(b.identity));
  }

  private async complete(record: FlowRecord, code: string): Promise<void> {
    const root = this.deps.root ?? memberStoreRoot();
    if (record.gatewayStore) return this.completeInStore(record, code, root, record.gatewayStore);
    const isUltra = record.route === "google-ai-plan";
    const client = await (isUltra
      ? (this.deps.loadUltraClient ?? (() => loadGeminiUltraClient()))()
      : (this.deps.loadClient ?? (() => loadGeminiClient()))());
    const identity = record.dto.identity;
    const net = { ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}), now: this.now, redirectUri: record.redirectUri };
    const persist = this.deps.persist ?? ((id, p, kind) => pushLoginFile(`${GEMINI_PROVIDER}/${id}`, p, { root, ...(this.deps.persistOptions ?? {}), home: this.deps.persistOptions?.home ?? homedir() }, kind));
    const push = (path: string, kind: "login" | "marker") => persist(identity, path, kind).catch(() => ({ ok: false, note: "the store push failed" }));
    let grant: GeminiGrant;
    let email: string | undefined;
    if (isUltra) {
      const tokens = await exchangeUltraAuthorizationCode(client, code, record.verifier, record.redirectUri, record.dpopKey!, record.nonce!, net);
      if (!tokens.refreshToken) throw new GeminiLoginError("no_refresh_token", "Google returned no refresh token; remove this app's access in the Google account permissions page and sign in again");
      email = tokens.email ?? (await fetchAccountEmail(tokens.accessToken, this.deps.fetchImpl));
      grant = {
        route: "google-ai-plan",
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        dpopKey: record.dpopKey!,
        ...(tokens.dpopNonce ? { dpopNonce: tokens.dpopNonce } : {}),
        ...(tokens.sub ? { sub: tokens.sub } : {}),
        tier: { id: "google-ai-ultra", name: "Google AI Ultra" },
        ...(email ? { email } : {}),
        mintedAt: this.now(),
      };
    } else {
      const tokens = await exchangeAuthorizationCode(client, code, record.verifier, net);
      if (!tokens.refreshToken) throw new GeminiLoginError("no_refresh_token", "Google returned no refresh token; remove this app's access in the Google account permissions page and sign in again");
      let info;
      try {
        info = await loadCodeAssist(tokens.accessToken, this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {});
      } catch (err) {
        // Google blocked the account: record it (beside any older login) so the keep-alive stops calling Google and the console says why.
        if (isGoogleBlock(err)) {
          const marker = await writeGeminiBlocked(identity, err, () => new Date(this.now()), root).catch(() => undefined);
          if (marker) await push(marker, "marker");
        }
        throw err;
      }
      email = await fetchAccountEmail(tokens.accessToken, this.deps.fetchImpl);
      grant = {
        route: "antigravity",
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        projectId: info.projectId,
        ...(info.tier ? { tier: info.tier } : {}),
        ...(email ? { email } : {}),
        mintedAt: this.now(),
      };
    }
    const previousText = await readFile(geminiGrantPath(identity, root), "utf8").catch(() => undefined);
    const previous = await readGeminiGrant(identity, root);
    // The old refresh token is recorded as replaced (fingerprint only) before the new login is written, so a sync or import that
    // still carries it never puts the old login back over this sign-in.
    const replaced = previousText !== undefined && previous !== undefined && previous.refreshToken !== grant.refreshToken;
    let path: string;
    try {
      if (replaced) await recordLoginReplaced(GEMINI_PROVIDER, identity, previousText, root, this.now);
      path = await writeGeminiGrant(identity, grant, root);
      await clearGeminiRevoked(identity, root);
    } catch {
      throw new GeminiLoginError("store_failed", "signed in, but the login could not be written to the member store");
    }
    // The marker goes to the store first, so the guard is there before the new login lands.
    let pushed: { ok: boolean; note: string } = { ok: true, note: "" };
    if (replaced) {
      const m = await push(replacedMarkerPath(GEMINI_PROVIDER, identity, root), "marker");
      if (!m.ok) pushed = { ok: false, note: `the replaced-login marker was not pushed (${m.note}), so the new login was held back from the store` };
    }
    if (pushed.ok) pushed = await push(path, "login");
    const fp = geminiFingerprint(grant.refreshToken);
    const change = previous && previous.email && email && previous.email !== email ? { from: previous.email, to: email } : undefined;
    const routeText = isUltra ? "Google AI Ultra" : "Google One AI";
    record.dto.gateway = pushed.ok
      ? { outcome: "adopted", message: `${identity} signed in with ${routeText} (login ${fp}); the gateway store holds the login`, ...(change ? { accountChange: change } : {}) }
      : { outcome: "error", message: `signed in (login ${fp}), but the gateway store did not take it: ${pushed.note}` };
    if (!pushed.ok) record.dto.note = record.dto.gateway.message;
    this.end(record, "completed");
    if (pushed.ok) this.signedIn(identity);
  }

  /**
   * Gateway mode: the same sign-in as `complete`, with the rows written straight to the store. Row paths are the ones the gateway's
   * member store uses (HOME-relative), so every replica reads the login the way it reads any other.
   */
  private async completeInStore(record: FlowRecord, code: string, root: string, gw: GatewayRegistryDeps): Promise<void> {
    const identity = record.dto.identity;
    const checkIdentity = async () => {
      try {
        await (this.deps.resolveIdentity ?? resolveGeminiIdentity)(identity, gw);
      } catch (err) {
        throw new GeminiLoginError("store_failed", err instanceof HttpError ? err.message : "the Gemini registry could not be read");
      }
    };
    await checkIdentity();
    const isUltra = record.route === "google-ai-plan";
    const client = await (isUltra
      ? (this.deps.loadUltraClient ?? (() => loadGeminiUltraClient()))()
      : (this.deps.loadClient ?? (() => loadGeminiClient()))());
    const net = { ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}), now: this.now, redirectUri: record.redirectUri };
    const rowOf = (abs: string): string => {
      const rel = relative(this.deps.persistOptions?.home ?? homedir(), abs);
      if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) throw new GeminiLoginError("store_failed", "signed in, but the store row path cannot be formed (the member store is outside HOME)");
      return rel.split(sep).join("/");
    };
    let grant: GeminiGrant;
    let email: string | undefined;
    if (isUltra) {
      const tokens = await exchangeUltraAuthorizationCode(client, code, record.verifier, record.redirectUri, record.dpopKey!, record.nonce!, net);
      if (!tokens.refreshToken) throw new GeminiLoginError("no_refresh_token", "Google returned no refresh token; remove this app's access in the Google account permissions page and sign in again");
      email = tokens.email ?? (await fetchAccountEmail(tokens.accessToken, this.deps.fetchImpl));
      grant = {
        route: "google-ai-plan",
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        dpopKey: record.dpopKey!,
        ...(tokens.dpopNonce ? { dpopNonce: tokens.dpopNonce } : {}),
        ...(tokens.sub ? { sub: tokens.sub } : {}),
        tier: { id: "google-ai-ultra", name: "Google AI Ultra" },
        ...(email ? { email } : {}),
        mintedAt: this.now(),
      };
    } else {
      const tokens = await exchangeAuthorizationCode(client, code, record.verifier, net);
      if (!tokens.refreshToken) throw new GeminiLoginError("no_refresh_token", "Google returned no refresh token; remove this app's access in the Google account permissions page and sign in again");
      let info;
      try {
        info = await loadCodeAssist(tokens.accessToken, this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {});
      } catch (err) {
        // Google blocked the account: the marker goes to the store (beside any older login) so the keep-alive stops calling Google.
        if (isGoogleBlock(err)) {
          await checkIdentity();
          const marker = `${JSON.stringify(geminiBlockedMarker(err, () => new Date(this.now())))}\n`;
          await putGatewayCredential(GEMINI_PROVIDER, identity, rowOf(geminiBlockedPath(identity, root)), gw, () => marker, "marker").catch(() => undefined);
        }
        throw err;
      }
      email = await fetchAccountEmail(tokens.accessToken, this.deps.fetchImpl);
      grant = {
        route: "antigravity",
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        projectId: info.projectId,
        ...(info.tier ? { tier: info.tier } : {}),
        ...(email ? { email } : {}),
        mintedAt: this.now(),
      };
    }
    const grantRow = rowOf(geminiGrantPath(identity, root));
    await checkIdentity();
    let previousText: string | undefined;
    try {
      previousText = await readGatewayRow(grantRow, gw);
    } catch (e) {
      throw new GeminiLoginError("store_failed", `signed in, but the gateway store could not be read (${e instanceof HttpError ? e.message : "store failed"}); nothing was saved`);
    }
    const previous = previousText === undefined ? undefined : parseGeminiGrant(previousText);
    const replaced = previousText !== undefined && previous !== undefined && previous.refreshToken !== grant.refreshToken;
    let pushed: { ok: boolean; note: string } = { ok: true, note: "" };
    try {
      if (replaced) {
        // The marker goes first, so the guard is in the store before the new login lands.
        await putGatewayCredential(
          GEMINI_PROVIDER,
          identity,
          rowOf(replacedMarkerPath(GEMINI_PROVIDER, identity, root)),
          gw,
          (current) => {
            let earlier: string[] = [];
            try {
              const m = current ? (JSON.parse(current) as { fingerprints?: unknown }) : undefined;
              if (Array.isArray(m?.fingerprints)) earlier = m.fingerprints.filter((f): f is string => typeof f === "string");
            } catch {
              // An unreadable marker is replaced.
            }
            return `${JSON.stringify({ at: new Date(this.now()).toISOString(), fingerprints: [...new Set([...earlier, ...refreshFingerprints(previousText!)])] })}\n`;
          },
          "marker",
        );
      }
      await putGatewayCredential(GEMINI_PROVIDER, identity, grantRow, gw, () => `${JSON.stringify(grant, null, 2)}\n`);
    } catch (e) {
      pushed = { ok: false, note: e instanceof HttpError ? e.message : "the store push failed" };
    }
    const fp = geminiFingerprint(grant.refreshToken);
    const change = previous && previous.email && email && previous.email !== email ? { from: previous.email, to: email } : undefined;
    const routeText = isUltra ? "Google AI Ultra" : "Google One AI";
    record.dto.gateway = pushed.ok
      ? { outcome: "adopted", message: `${identity} signed in with ${routeText} (login ${fp}); the gateway store holds the login`, ...(change ? { accountChange: change } : {}) }
      : { outcome: "error", message: `signed in (login ${fp}), but the gateway store did not take it: ${pushed.note}. Nothing was saved; sign in again` };
    if (!pushed.ok) record.dto.note = record.dto.gateway.message;
    this.end(record, "completed");
    if (pushed.ok) this.signedIn(identity);
  }

  private signedIn(identity: string): void {
    try {
      this.deps.onSignedIn?.(GEMINI_PROVIDER, identity);
    } catch {
      // A trigger failure never changes the sign-in result.
    }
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
export type GeminiLoginManagerLike = Pick<GeminiLoginManager, "has" | "list" | "get" | "start" | "submit" | "cancel" | "authEntries"> &
  Partial<Pick<GeminiLoginManager, "handleCallback">>;

